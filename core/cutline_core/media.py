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

The clock (docs/timeline.md, "Clock"): every time Cutline stores (words, peaks,
`duration_ms`, kept ranges) is milliseconds from the **container start** (ffprobe's
`format.start_time`), which is what ffmpeg's filter graph (the export's `atrim`) and the
browser's `currentTime` count from. A file's audio may start later than its container
(screen recordings, OBS, some phones), so every decode goes through
`audio_decode_args`, which pads the leading gap with silence: decoded sample 0 is
container time 0.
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

# Audio that starts more than this long after the container start is refused: the
# leading silence would have to be decoded, stored and shown as if it were content.
MAX_AUDIO_OFFSET_MS = 10_000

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
    "audio_offset",
    "normalize_failed",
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
    # How long after the container start the first audio stream starts (ms, >= 0).
    audio_offset_ms: int = 0
    # format.start_time (s; 0 when missing), and the earliest start of the streams we use.
    container_start_s: float = 0.0
    earliest_stream_start_s: float | None = None


def ffmpeg_input_args(path: Path) -> list[str]:
    """`-i` arguments for a local file, with the protocol whitelist applied.

    The `file:` prefix stops ffmpeg from reading a path containing `:` as a protocol.
    """
    return [*INPUT_SAFETY_ARGS, "-i", f"file:{path}"]


def audio_clock_filters() -> str:
    """THE clock rule for audio, as a filter chain: the one place it is written.

    Every audio decode (`audio_decode_args`: probe's measurement, transcription, peaks)
    and the export's audio chain start with it, so all of them hear the same sample at
    the same time (docs/timeline.md, "Clock"). The rule is what Chrome plays:

    - the first audio frame plays at its own container time (its timestamp after the
      ffmpeg CLI has subtracted `format.start_time`); the gap before it is silence;
    - after that, time is the **sample count**: a timestamp gap or overlap later in the
      stream is ignored (Chrome plays the samples back to back; measured with 50 ms and
      300 ms gaps).

    `asetpts=N/SR/TB+STARTPTS` restamps every frame from the sample count, starting at
    the first frame's own timestamp, so the stream has no internal gaps left. Then
    `aresample=async=1:first_pts=0` pads the leading gap with silence to the sample
    (it pads any leading gap, however small, from the timestamps). With contiguous
    timestamps its later compensation has nothing to do (`min_hard_comp` is spelled out
    at its default, 100 ms, so every caller gets the same filter; soft compensation stays
    off). The leading pad happens whatever its size: first_pts isn't subject to it.
    """
    return "asetpts=N/SR/TB+STARTPTS,aresample=async=1:first_pts=0:min_hard_comp=0.1"


def audio_decode_args(rate: int) -> list[str]:
    """Output arguments that decode the first audio stream to mono s16le at `rate`, on the
    container clock (`audio_clock_filters`): decoded sample 0 is container time 0.

    A raw PCM output ignores timestamps, so without the clock filters it would begin
    with the first decoded audio sample, wherever that lies.
    """
    return [
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-af",
        f"{audio_clock_filters()},aresample={rate}",
        "-ac",
        "1",
        "-ar",
        str(rate),
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
    ]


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

    # The container clock starts at format.start_time (what ffmpeg subtracts); a missing
    # value means 0. The audio offset is where the audio starts on that clock.
    container_start_s = _num(fmt.get("start_time")) or 0.0
    audio_offset_ms = 0
    if audio is not None:
        audio_start = _num(audio.get("start_time"))
        if audio_start is not None:
            audio_offset_ms = round((audio_start - container_start_s) * 1000)
    stream_starts = [
        t for t in (_num(st.get("start_time")) for st in (audio, video) if st is not None) if t is not None
    ]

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
        audio_offset_ms=audio_offset_ms,
        container_start_s=container_start_s,
        earliest_stream_start_s=min(stream_starts, default=None),
    )


def check_size(size_bytes: int, settings: Settings) -> None:
    """C7 size limit. Usable before downloading (from a storage HEAD) and after."""
    if size_bytes > settings.max_upload_bytes:
        limit_mb = settings.max_upload_bytes / (1024 * 1024)
        raise MediaCheckError("too_large", f"This file is larger than the {limit_mb:g} MB limit.")


def check_audio_offset(offset_ms: int) -> None:
    """The audio must start at or after the container start, and not absurdly late."""
    if offset_ms < 0:
        raise MediaCheckError(
            "audio_offset",
            "This file's audio starts before the file itself does, so we can't line it up with the video.",
        )
    if offset_ms > MAX_AUDIO_OFFSET_MS:
        raise MediaCheckError(
            "audio_offset",
            f"This file's audio starts {offset_ms / 1000:.1f} s into the file. We can only line up "
            f"audio that starts within the first {MAX_AUDIO_OFFSET_MS // 1000} s.",
        )


def check_stream_limits(result: ProbeResult, settings: Settings) -> None:
    """The C7 checks that don't depend on the duration: size, format, an audio stream, its start."""
    check_size(result.size_bytes, settings)
    if result.format_name not in ALLOWED_FORMATS:
        raise MediaCheckError("unsupported_format", UNSUPPORTED_MESSAGE)
    if not result.has_audio:
        raise MediaCheckError("no_audio", "This file has no audio track, so there is nothing to transcribe.")
    check_audio_offset(result.audio_offset_ms)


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
    """Where the first audio stream ends on the container clock: decode it and count samples.

    The decode starts at container time 0 (`audio_decode_args` pads a late audio start
    with silence), so the count is the audio's offset plus its length: the end of the
    audio in container time, which is the `duration_ms` every other time is bounded by.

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
        *audio_decode_args(MEASURE_RATE),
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


# --- Container normalization (docs/timeline.md, "Clock") ------------------------------

# The mp4/mov family is the only one remuxed: there a container start above 0 is a real
# timestamp offset, and Chrome counts currentTime from timestamp 0 while ffmpeg counts
# from format.start_time. (An mp3's start_time of ~25 ms is the decoder delay, which
# both ffmpeg and the browser drop; a wav has no timestamps.)
MP4_FAMILY = "mov,mp4,m4a,3gp,3g2,mj2"
CONTAINER_START_TOLERANCE_S = 0.001
REMUX_TIMEOUT_S = 300.0
NORMALIZE_FAILED_MESSAGE = (
    "We couldn't prepare this file for editing. Please export it again and re-upload it."
)


def needs_normalizing(result: ProbeResult) -> bool:
    """True if the container doesn't start at 0 (or a stream starts before it does)."""
    if result.format_name != MP4_FAMILY:
        return False
    if abs(result.container_start_s) > CONTAINER_START_TOLERANCE_S:
        return True
    earliest = result.earliest_stream_start_s
    return earliest is not None and earliest < result.container_start_s - CONTAINER_START_TOLERANCE_S


def remux_args(src: Path, dest: Path, muxer: str) -> list[str]:
    """Stream copy of the first video (if any) and audio stream, metadata dropped.

    The ffmpeg CLI subtracts format.start_time from every timestamp, and the mp4/mov
    muxer then writes an edit list for B-frame and priming delays, so the output's
    format.start_time is 0 with the content at the same container time. (Not
    `-avoid_negative_ts make_zero`: it zeroes the first *decode* timestamp, which leaves
    the presentation start at the B-frame delay, e.g. 80 ms, so it never reaches 0.)
    """
    return [
        FFMPEG,
        "-nostdin",
        "-v",
        "error",
        "-y",
        *ffmpeg_input_args(src),
        "-map",
        "0:v:0?",
        "-map",
        "0:a:0",
        "-c",
        "copy",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-sn",
        "-dn",
        "-movflags",
        "+faststart",
        "-f",
        muxer,
        f"file:{dest}",
    ]


async def normalize_container(
    path: Path, workdir: Path, settings: Settings, *, timeout_s: float = REMUX_TIMEOUT_S
) -> Path | None:
    """Remux `path` so its container starts at 0, if it needs it. Returns the new file or None.

    Raises MediaCheckError when the remux fails, still doesn't start at 0, or is over the
    upload limit. A file this returns is the one to store, and probing it again returns
    None (so a rerun of the probe job does nothing more).
    """
    header = await probe_file(path)
    if not needs_normalizing(header):
        return None
    # The cheap checks first, so a file we would refuse anyway is never remuxed.
    check_stream_limits(header, settings)
    if header.duration_ms > HEADER_REJECT_FACTOR * settings.max_duration_ms:
        raise _too_long(settings)
    for muxer in ("mp4", "mov"):  # mp4 first (what browsers expect); mov holds what mp4 can't
        dest = workdir / f"normalized.{muxer}"
        try:
            code, _, _ = await run_process(remux_args(path, dest, muxer), timeout_s=timeout_s)
        except TimeoutError:
            raise MediaCheckError("normalize_failed", NORMALIZE_FAILED_MESSAGE) from None
        if code == 0:
            break
    else:
        raise MediaCheckError("normalize_failed", NORMALIZE_FAILED_MESSAGE)
    after = await probe_file(dest)
    if needs_normalizing(after):
        raise MediaCheckError("normalize_failed", NORMALIZE_FAILED_MESSAGE)
    if after.size_bytes > settings.max_upload_bytes:
        limit_mb = settings.max_upload_bytes / (1024 * 1024)
        raise MediaCheckError(
            "too_large", f"Once prepared for editing, this file is larger than the {limit_mb:g} MB limit."
        )
    return dest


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
