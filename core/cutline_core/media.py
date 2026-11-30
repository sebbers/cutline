"""Media checks shared by api and worker (ffprobe limits, C7). Owned by Track C.

Nothing here trusts what the client said about the file: the container format and
streams come from ffprobe run on the bytes we stored, the duration is measured by
decoding the audio (a header can be an estimate or a lie), and the size comes from
the file on disk (or the storage HEAD). The client's mime type is never consulted.

ffprobe and ffmpeg always run with an argument list (never a shell string), a
timeout, `-protocol_whitelist file` and `-format_whitelist` (only the demuxers we
accept), so a crafted playlist or concat file can't make them open a URL or another
file. The decodes are also capped at the probed duration plus a little (`-t`), so
a container whose header lies about its length can't make us decode hours of audio.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Literal

from cutline_core.settings import Settings

FFPROBE = "ffprobe"
FFMPEG = "ffmpeg"
PROBE_TIMEOUT_S = 30.0
# Measuring the duration decodes the audio: about 0.3 s per 10 minutes on a laptop.
MEASURE_TIMEOUT_S = 300.0
MEASURE_RATE = 8000
# A header claiming more than this many times the limit is rejected without decoding
# (a VBR estimate is never that far off).
HEADER_REJECT_FACTOR = 2

# Container formats we accept, by ffprobe's `format.format_name`. The spec allows
# mp4, mov, m4a, mp3 and wav; ffprobe reports mp4/mov/m4a as one demuxer.
ALLOWED_FORMATS: frozenset[str] = frozenset({"mov,mp4,m4a,3gp,3g2,mj2", "mp3", "wav"})

# Only plain files may be opened, never URLs.
PROTOCOL_ARGS: tuple[str, ...] = ("-protocol_whitelist", "file")
# Only the demuxers we accept may run (no concat, hls, image2, ...).
FORMAT_WHITELIST = "mov,mp4,m4a,3gp,3g2,mj2,mp3,wav"
INPUT_SAFETY_ARGS: tuple[str, ...] = (*PROTOCOL_ARGS, "-format_whitelist", FORMAT_WHITELIST)

# Decodes stop this long after the probed duration ...
DECODE_SLACK_MS = 1000
# ... and a decode longer than the probed (measured) duration by more than this
# means the two decodes disagree, so the media fails. Since probe measures the real
# length, this is only a backstop.
DURATION_TOLERANCE_MS = 500

MediaErrorCode = Literal[
    "not_media",
    "unsupported_format",
    "no_audio",
    "no_duration",
    "too_long",
    "too_large",
    "probe_timeout",
    "duration_mismatch",
]

NOT_MEDIA_MESSAGE = "This file isn't a media file we can read."
UNSUPPORTED_MESSAGE = "This file type isn't supported. Upload an mp4, mov, m4a, mp3 or wav file."


class MediaCheckError(Exception):
    """A file failed a C7 check. `message` is safe to show the user."""

    def __init__(self, code: MediaErrorCode, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code: MediaErrorCode = code
        self.message = message


@dataclass(frozen=True, slots=True)
class ProbeResult:
    """What ffprobe says, except duration_ms after `probe_and_check`, which is measured.

    `container_duration_ms` is the length the header claims. It can be wrong: ffprobe
    estimates a VBR mp3 without a Xing header from its bitrate, and a crafted
    container can simply lie. `probe_and_check` replaces `duration_ms` with the
    length of the decoded audio.
    """

    format_name: str
    size_bytes: int
    duration_ms: int
    has_audio: bool
    audio_codec: str | None
    sample_rate: int | None
    channels: int | None
    has_video: bool
    video_codec: str | None
    width: int | None
    height: int | None
    container_duration_ms: int | None = None


def ffmpeg_input_args(path: Path) -> list[str]:
    """`-i` arguments for a local file, with the protocol whitelist applied.

    The `file:` prefix stops ffmpeg from reading a path containing `:` as a protocol.
    """
    return [*INPUT_SAFETY_ARGS, "-i", f"file:{path}"]


def decode_limit_args(duration_ms: int) -> list[str]:
    """Output `-t` that stops a decode just after the probed duration."""
    return ["-t", f"{(duration_ms + DECODE_SLACK_MS) / 1000:.3f}"]


def check_decoded_length(decoded_ms: int, duration_ms: int) -> None:
    """Reject a file whose audio runs well past the duration ffprobe reported."""
    if decoded_ms > duration_ms + DURATION_TOLERANCE_MS:
        raise MediaCheckError(
            "duration_mismatch",
            "This file's audio is longer than its header says, so we can't process it safely.",
        )


def ffprobe_args(path: Path) -> list[str]:
    return [
        FFPROBE,
        "-v",
        "error",
        "-hide_banner",
        *INPUT_SAFETY_ARGS,
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        f"file:{path}",
    ]


def _num(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        f = float(value)
    elif isinstance(value, str):
        try:
            f = float(value)
        except ValueError:
            return None
    else:
        return None
    return f if math.isfinite(f) else None


def _pos_int(value: Any) -> int | None:
    f = _num(value)
    if f is None or f <= 0:
        return None
    return int(f)


def parse_ffprobe(data: Mapping[str, Any], *, size_bytes: int) -> ProbeResult:
    """Turn `ffprobe -show_format -show_streams -print_format json` output into a ProbeResult.

    Cover art in an mp3 or m4a is a video stream with the attached_pic disposition;
    it doesn't count as video.
    """
    fmt = data.get("format")
    streams = data.get("streams")
    if not isinstance(fmt, Mapping) or not isinstance(streams, Sequence):
        raise MediaCheckError("not_media", NOT_MEDIA_MESSAGE)
    format_name = str(fmt.get("format_name") or "")

    audio: Mapping[str, Any] | None = None
    video: Mapping[str, Any] | None = None
    stream_durations: list[float] = []
    for s in streams:
        if not isinstance(s, Mapping):
            continue
        kind = s.get("codec_type")
        disposition = s.get("disposition")
        attached_pic = isinstance(disposition, Mapping) and bool(disposition.get("attached_pic"))
        if kind == "audio" and audio is None:
            audio = s
        elif kind == "video" and video is None and not attached_pic:
            video = s
        else:
            continue
        d = _num(s.get("duration"))
        if d is not None and d > 0:
            stream_durations.append(d)

    duration_s = _num(fmt.get("duration"))
    if duration_s is None or duration_s <= 0:
        duration_s = max(stream_durations, default=0.0)
    duration_ms = round(duration_s * 1000)

    return ProbeResult(
        format_name=format_name,
        size_bytes=size_bytes,
        duration_ms=duration_ms,
        has_audio=audio is not None,
        audio_codec=str(audio.get("codec_name")) if audio is not None else None,
        sample_rate=_pos_int(audio.get("sample_rate")) if audio is not None else None,
        channels=_pos_int(audio.get("channels")) if audio is not None else None,
        has_video=video is not None,
        video_codec=str(video.get("codec_name")) if video is not None else None,
        width=_pos_int(video.get("width")) if video is not None else None,
        height=_pos_int(video.get("height")) if video is not None else None,
    )


def check_size(size_bytes: int, settings: Settings) -> None:
    """C7 size limit. Usable before downloading (from a storage HEAD) and after."""
    if size_bytes > settings.max_upload_bytes:
        limit_mb = settings.max_upload_bytes / (1024 * 1024)
        raise MediaCheckError("too_large", f"This file is larger than the {limit_mb:g} MB limit.")


def check_stream_limits(result: ProbeResult, settings: Settings) -> None:
    """The C7 checks that don't depend on the duration: size, format, an audio stream."""
    check_size(result.size_bytes, settings)
    if result.format_name not in ALLOWED_FORMATS:
        raise MediaCheckError("unsupported_format", UNSUPPORTED_MESSAGE)
    if not result.has_audio:
        raise MediaCheckError("no_audio", "This file has no audio track, so there is nothing to transcribe.")


def _too_long(settings: Settings) -> MediaCheckError:
    minutes = settings.max_duration_ms / 60000
    return MediaCheckError("too_long", f"This file is longer than the {minutes:g} minute limit.")


def check_duration(duration_ms: int, settings: Settings) -> None:
    if duration_ms <= 0:
        raise MediaCheckError("no_duration", "We couldn't read the length of this file.")
    if duration_ms > settings.max_duration_ms:
        raise _too_long(settings)


def check_limits(result: ProbeResult, settings: Settings) -> None:
    """Every C7 check on a probed file. Raises MediaCheckError with a user-safe message."""
    check_stream_limits(result, settings)
    check_duration(result.duration_ms, settings)


async def run_process(args: Sequence[str], *, timeout_s: float) -> tuple[int, bytes, bytes]:
    """Run a command (argument list, no shell) and return (returncode, stdout, stderr).

    On timeout (or cancellation) the process is killed; a timeout raises TimeoutError.
    """
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        async with asyncio.timeout(timeout_s):
            stdout, stderr = await proc.communicate()
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        raise
    assert proc.returncode is not None
    return proc.returncode, stdout, stderr


async def _file_size(path: Path) -> int:
    stat = await asyncio.to_thread(path.stat)
    return stat.st_size


async def probe_file(path: Path, *, timeout_s: float = PROBE_TIMEOUT_S) -> ProbeResult:
    """Run ffprobe on a local file. Raises MediaCheckError if it isn't readable media."""
    size_bytes = await _file_size(path)
    try:
        code, stdout, stderr = await run_process(ffprobe_args(path), timeout_s=timeout_s)
    except TimeoutError:
        raise MediaCheckError("probe_timeout", "Reading this file took too long.") from None
    if code != 0:
        if b"not on whitelist" in stderr:
            raise MediaCheckError("unsupported_format", UNSUPPORTED_MESSAGE)
        raise MediaCheckError("not_media", NOT_MEDIA_MESSAGE)
    try:
        data = json.loads(stdout)
    except ValueError:
        raise MediaCheckError("not_media", NOT_MEDIA_MESSAGE) from None
    if not isinstance(data, Mapping):
        raise MediaCheckError("not_media", NOT_MEDIA_MESSAGE)
    return parse_ffprobe(data, size_bytes=size_bytes)


async def measure_audio_ms(path: Path, *, cap_ms: int, timeout_s: float = MEASURE_TIMEOUT_S) -> int:
    """The real length of the first audio stream: decode it and count the samples.

    The decode is mono 8 kHz s16le into a pipe that we count and discard (about
    0.3 s of CPU per 10 minutes of audio), and it stops at `cap_ms`. Counting
    samples, rather than reading timestamps, means neither the header nor the
    container's index can make the file look shorter than the audio it holds.
    """
    args = [
        FFMPEG,
        "-nostdin",
        "-v",
        "error",
        *ffmpeg_input_args(path),
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-ac",
        "1",
        "-ar",
        str(MEASURE_RATE),
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "-t",
        f"{cap_ms / 1000:.3f}",
        "pipe:1",
    ]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    assert proc.stdout is not None
    total = 0
    try:
        async with asyncio.timeout(timeout_s):
            while chunk := await proc.stdout.read(1 << 16):
                total += len(chunk)
            code = await proc.wait()
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        raise
    if code != 0:
        raise MediaCheckError("not_media", NOT_MEDIA_MESSAGE)
    return total // 2 * 1000 // MEASURE_RATE


async def probe_and_check(
    path: Path,
    settings: Settings,
    *,
    timeout_s: float = PROBE_TIMEOUT_S,
    measure_timeout_s: float = MEASURE_TIMEOUT_S,
) -> ProbeResult:
    """Size check, ffprobe, the stream checks, then measure the real duration and check it.

    The returned `duration_ms` is the measured one; the header's value is kept in
    `container_duration_ms`. A header that claims far more than the limit is
    rejected without decoding anything.
    """
    check_size(await _file_size(path), settings)
    header = await probe_file(path, timeout_s=timeout_s)
    check_stream_limits(header, settings)
    if header.duration_ms > HEADER_REJECT_FACTOR * settings.max_duration_ms:
        raise _too_long(settings)
    try:
        measured = await measure_audio_ms(
            path, cap_ms=settings.max_duration_ms + DECODE_SLACK_MS, timeout_s=measure_timeout_s
        )
    except TimeoutError:
        raise MediaCheckError("probe_timeout", "Reading this file took too long.") from None
    result = replace(header, duration_ms=measured, container_duration_ms=header.duration_ms)
    check_duration(result.duration_ms, settings)
    return result
