"""The `export` job: render an edit's kept ranges to mp4/m4a with captions. Owned by Track H.

Contract: docs/export-and-share.md. How the render works: docs/rendering.md.

One job renders one `exports` row (payload `{"export_id": "<uuid>"}`):

1. Load the export, its edit revision, the pinned transcript's words and the media.
   A ready or failed export is left alone (C2). queued -> rendering (fenced).
2. Kept ranges come from `cutline_core.timeline.compute_timeline`; captions from
   `cutline_core.captions` (`edited_words` -> `build_cues` -> `to_webvtt` / `to_srt`).
3. One ffmpeg run renders every kept range (see `build_filtergraph`), re-encoding
   H.264 + AAC (mp4) or AAC (m4a), with burned-in captions when asked.
4. The output is checked (C4: its duration is within one frame, or 10 ms of audio, of
   the timeline's total) before anything is uploaded.
5. Every object is uploaded under the deterministic keys of `cutline_core.storage_keys`,
   and only then, in one fenced transaction, the row gets its keys and facts and
   becomes ready (C10). A rerun overwrites the same keys (C2).

Errors: bad input and a C4 mismatch fail the export at once (PermanentJobError);
anything else (storage, a crashed ffmpeg, a timeout) is retried by the runner, and
`on_export_dead` fails the export when the last attempt dies.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import re
import shutil
import tempfile
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

from cutline_core import queue
from cutline_core.captions import (
    DEFAULT_MAX_CHARS,
    Cue,
    EditedWord,
    build_cues,
    edited_words,
    to_srt,
    to_webvtt,
)
from cutline_core.db import Conn
from cutline_core.media import FFMPEG, FFPROBE, INPUT_SAFETY_ARGS, ffmpeg_input_args, measure_audio_ms
from cutline_core.models.events import ExportEvent, ServerEvent
from cutline_core.models.exports import AspectRatio, ExportFormat
from cutline_core.models.jobs import Job
from cutline_core.queries import exports_worker
from cutline_core.queries.exports_worker import ExportRow, ReadyFacts, RenderInput
from cutline_core.queue import JobContext, PermanentJobError
from cutline_core.storage_keys import (
    CAPTIONS_CONTENT_TYPE,
    EXPORT_MEDIA_CONTENT_TYPE,
    export_captions_key,
    export_media_key,
    export_vtt_key,
)
from cutline_core.timeline import Timeline, TimelineError, compute_timeline

log = logging.getLogger(__name__)

# --- User-safe messages ------------------------------------------------------------

FAILED_MESSAGE = "We couldn't render this export. Please try again."
MISSING_MESSAGE = "The edit or media for this export no longer exists."
NOT_READY_MESSAGE = "The media for this export isn't ready."
NO_VIDEO_MESSAGE = "This media has no video, so it can only be exported as audio (m4a)."
EMPTY_MESSAGE = "This edit removes everything, so there is nothing to export."
MISMATCH_MESSAGE = "The rendered file didn't match the edit, so it wasn't published. Please try again."
AUDIO_OFFSET_MESSAGE = "This file's audio starts too long after its video, so we can't export it."
NO_BURN_IN_MESSAGE = "Burned-in captions aren't available on this server. Choose a caption file instead."

# --- Render settings ---------------------------------------------------------------

FADE_MS = 5  # a fade in and out inside each kept range at a cut, so joins don't click
MAX_LANDSCAPE = (1920, 1080)  # 16:9 output (a source smaller than this is not upscaled)
MAX_PORTRAIT = (1080, 1920)  # 9:16 output
DEFAULT_FPS = Fraction(30)
MIN_FPS = Fraction(24)
MAX_FPS = Fraction(60)
HDR_TRANSFERS = frozenset({"arib-std-b67", "smpte2084"})  # HLG, PQ
MAX_AUDIO_OFFSET_MS = 10_000  # audio starting later than this after the container is refused
VIDEO_PRESET = "veryfast"
VIDEO_CRF = "20"
AUDIO_BITRATE = 160_000
# Peak video bitrate (VBV). It bounds the output size, which bounds the temp disk.
MAXRATE_HD = 8_000_000
MAXRATE_LARGE = 16_000_000
AUDIO_TOLERANCE_MS = 10  # C4
AAC_FRAME_SAMPLES = 1024
TIMEOUT_BASE_S = 300.0
TIMEOUT_PER_SOURCE_S = 4.0  # seconds of render time allowed per second of source
DISK_MARGIN_BYTES = 64 * 1024 * 1024
PROGRESS_CAP = 0.95  # 1.0 is written only after the export is ready
PROGRESS_INTERVAL_S = 1.0
STDERR_TAIL_BYTES = 4000

# Burned-in captions: line length per output shape (the cues come from build_cues).
BURN_MAX_CHARS_PORTRAIT = 26
BURN_FONT = "Sans"  # fontconfig resolves the generic family to whatever is installed


class RenderError(RuntimeError):
    """ffmpeg failed or produced something unusable. Retryable unless `permanent`."""

    def __init__(self, message: str, *, permanent: bool = False, user_message: str = FAILED_MESSAGE) -> None:
        super().__init__(message)
        self.permanent = permanent
        self.user_message = user_message


# --- ffmpeg capabilities ------------------------------------------------------------

_capabilities: dict[str, Any] = {}


async def _ffmpeg_text(*args: str) -> str:
    proc = await asyncio.create_subprocess_exec(
        FFMPEG,
        "-hide_banner",
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        async with asyncio.timeout(30):
            out, _ = await proc.communicate()
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        raise
    return out.decode(errors="replace")


async def ffmpeg_filters() -> frozenset[str]:
    """The filter names this ffmpeg has (cached per process)."""
    if "filters" not in _capabilities:
        names = set()
        for line in (await _ffmpeg_text("-filters")).splitlines():
            parts = line.split()
            if len(parts) >= 3 and "->" in parts[2]:
                names.add(parts[1])
        _capabilities["filters"] = frozenset(names)
    filters: frozenset[str] = _capabilities["filters"]
    return filters


async def ffmpeg_major_version() -> int:
    """ffmpeg's major version; a git build ("N-...") counts as new."""
    if "major" not in _capabilities:
        first = (await _ffmpeg_text("-version")).splitlines()[:1]
        m = re.match(r"ffmpeg version n?(\d+)", first[0]) if first else None
        _capabilities["major"] = int(m.group(1)) if m else 99
    major: int = _capabilities["major"]
    return major


async def filter_script_args(path: Path) -> list[str]:
    """Read the filter graph from a file: a graph of thousands of ranges is too long for argv.

    ffmpeg 7 reads an option's value from a file with `-/option`; older versions have
    `-filter_complex_script` (deprecated in 7).
    """
    if await ffmpeg_major_version() >= 7:
        return ["-/filter_complex", str(path)]
    return ["-filter_complex_script", str(path)]


# --- Source facts -------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class SourceInfo:
    """What the render needs to know about the downloaded source, from ffprobe.

    Times are on the container clock (0 = the file's start), which is the clock of the
    transcript, the timeline and ffmpeg's filter graph alike.
    """

    duration_ms: int
    has_video: bool
    width: int | None  # display size: rotation and pixel aspect applied
    height: int | None
    # Non-square pixels: scale the (rotated) picture to this size first, then crop.
    display_scale: tuple[int, int] | None
    fps: Fraction | None  # the output frame rate (see `output_fps`)
    sample_rate: int | None
    channels: int | None
    audio_offset_s: float = 0.0  # where the audio starts after the container's start
    hdr_transfer: str | None = None  # "arib-std-b67" (HLG) or "smpte2084" (PQ)
    color_primaries: str | None = None
    color_space: str | None = None


def _fraction(raw: object) -> Fraction | None:
    """ "30000/1001", "16:9" or "25" -> a positive Fraction, else None."""
    try:
        value = Fraction(str(raw).replace(":", "/"))
    except (ValueError, ZeroDivisionError):
        return None
    return value if value > 0 else None


def _rotation(stream: Mapping[str, Any]) -> int:
    rot: object = None
    for side in stream.get("side_data_list") or ():
        if isinstance(side, Mapping) and "rotation" in side:
            rot = side["rotation"]
    tags = stream.get("tags")
    if rot is None and isinstance(tags, Mapping):
        rot = tags.get("rotate")
    try:
        return round(float(str(rot))) % 360 if rot is not None else 0
    except ValueError:
        return 0


def _seconds(raw: object) -> float | None:
    try:
        return float(str(raw)) if raw is not None else None
    except ValueError:
        return None


def output_fps(r_frame_rate: object, avg_frame_rate: object) -> Fraction:
    """The constant output rate, which also sets C4's one-frame video tolerance.

    `r_frame_rate` (the stream's base rate) is preferred: a variable-rate source's
    average can be far lower than its real rate (a pause in a phone recording). The
    result is kept within 24..60 fps, so a slideshow-like source can't make frames (and
    the tolerance) long, and a bogus 90000 fps can't explode the frame count.
    """
    for raw in (r_frame_rate, avg_frame_rate):
        rate = _fraction(raw)
        if rate is not None and MIN_FPS <= rate <= MAX_FPS:
            return rate
    rate = _fraction(r_frame_rate) or _fraction(avg_frame_rate) or DEFAULT_FPS
    return min(max(rate, MIN_FPS), MAX_FPS)


def parse_source(data: Mapping[str, Any]) -> SourceInfo:
    """ffprobe JSON (-show_format -show_streams) -> SourceInfo. Cover art isn't video."""
    streams = [s for s in data.get("streams") or () if isinstance(s, Mapping)]
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    video = next(
        (
            s
            for s in streams
            if s.get("codec_type") == "video"
            and not (isinstance(s.get("disposition"), Mapping) and s["disposition"].get("attached_pic"))
        ),
        None,
    )
    fmt = data.get("format") if isinstance(data.get("format"), Mapping) else {}
    assert isinstance(fmt, Mapping)
    duration_ms = round((_seconds(fmt.get("duration")) or 0.0) * 1000)
    container_start = _seconds(fmt.get("start_time")) or 0.0
    audio_start = _seconds(audio.get("start_time")) if audio is not None else None
    audio_offset_s = max(0.0, audio_start - container_start) if audio_start is not None else 0.0

    width = height = None
    display_scale = None
    fps = None
    hdr = primaries = space = None
    if video is not None:
        w, h = int(video.get("width") or 0), int(video.get("height") or 0)
        sar = _fraction(video.get("sample_aspect_ratio")) or Fraction(1)
        if w > 0 and h > 0:
            # ffmpeg rotates (transposes) before our filters, which also inverts the SAR.
            if _rotation(video) in (90, 270):
                w, h, sar = h, w, 1 / sar
            if sar != 1:
                w = max(2, int(w * sar) // 2 * 2)
                display_scale = (w, h)
            width, height = w, h
        fps = output_fps(video.get("r_frame_rate"), video.get("avg_frame_rate"))
        transfer = str(video.get("color_transfer") or "")
        if transfer in HDR_TRANSFERS:
            hdr = transfer
        primaries = str(video.get("color_primaries") or "") or None
        space = str(video.get("color_space") or "") or None
    return SourceInfo(
        duration_ms=duration_ms,
        has_video=video is not None and width is not None,
        width=width,
        height=height,
        display_scale=display_scale,
        fps=fps,
        sample_rate=int(audio["sample_rate"]) if audio is not None and audio.get("sample_rate") else None,
        channels=int(audio["channels"]) if audio is not None and audio.get("channels") else None,
        audio_offset_s=audio_offset_s,
        hdr_transfer=hdr,
        color_primaries=primaries,
        color_space=space,
    )


async def ffprobe_json(path: Path, *, timeout_s: float = 60.0) -> Mapping[str, Any]:
    args = [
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
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        async with asyncio.timeout(timeout_s):
            out, err = await proc.communicate()
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        raise
    if proc.returncode != 0:
        raise RenderError(f"ffprobe failed: {err.decode(errors='replace')[-500:]}")
    data = json.loads(out)
    if not isinstance(data, Mapping):
        raise RenderError("ffprobe printed no object")
    return data


# --- The plan ----------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Frame:
    """The picture: a centred crop of the source, then a scale to the output size."""

    crop_w: int
    crop_h: int
    out_w: int
    out_h: int


def _even(n: int) -> int:
    return max(2, n - n % 2)


def frame_for(src_w: int, src_h: int, aspect: AspectRatio) -> Frame:
    """Crop and output sizes. Output sizes are even (H.264 4:2:0 needs that).

    - `source`: the source framing at the source size (an odd edge loses one pixel).
    - `16:9` / `9:16`: the largest centred crop of that shape, scaled down to at most
      1920x1080 / 1080x1920; a smaller crop keeps its own size (never upscaled).
    """
    if aspect == "source":
        return Frame(_even(src_w), _even(src_h), _even(src_w), _even(src_h))
    num, den = (16, 9) if aspect == "16:9" else (9, 16)
    max_w, max_h = MAX_LANDSCAPE if aspect == "16:9" else MAX_PORTRAIT
    if src_w * den >= src_h * num:  # wider than the target: crop the sides
        crop_h, crop_w = src_h, src_h * num // den
    else:  # taller: crop top and bottom
        crop_w, crop_h = src_w, src_w * den // num
    crop_w, crop_h = max(crop_w, 2), max(crop_h, 2)
    if crop_w > max_w:
        return Frame(crop_w, crop_h, max_w, max_h)
    out_w = _even(crop_w)
    out_h = _even(out_w * den // num)
    return Frame(crop_w, crop_h, out_w, out_h)


@dataclass(frozen=True, slots=True)
class RenderPlan:
    fmt: ExportFormat
    kept: tuple[tuple[int, int], ...]  # source ms, from the timeline
    total_ms: int
    source_duration_ms: int  # the media's duration (the timeline's end)
    frame: Frame | None  # None for m4a
    fps: Fraction | None
    channels: int | None
    burn_in: Path | None  # an .ass file, or a directory of drawtext cue files
    burn_with_drawtext: bool = False
    audio_offset_samples: int = 0  # silence to put before the audio (container clock)
    display_scale: tuple[int, int] | None = None  # non-square pixels: scale to this first
    hdr_transfer: str | None = None
    # "tonemap": convert HDR to SDR BT.709 (zscale); "tag": keep it HDR, tagged as such.
    hdr_mode: Literal["tonemap", "tag"] | None = None
    color_primaries: str | None = None
    color_space: str | None = None

    @property
    def frame_ms(self) -> float:
        """One frame of the output rate (24..60 fps): C4's video tolerance."""
        return float(1000 / self.fps) if self.fps else 0.0


def _secs(ms: float) -> str:
    return f"{ms / 1000:.6f}"


# Boundaries in `select` and `setpts` are moved this far earlier, so a frame stamped
# exactly at a range start is in, and one exactly at the end is out, despite float error.
_EPS_S = 0.0000005


def _bound(ms: int) -> str:
    return f"{ms / 1000 - _EPS_S:.7f}"


def _batches(n: int) -> list[range]:
    """Split n ranges into about sqrt(n) consecutive batches of about sqrt(n) each."""
    size = math.isqrt(n - 1) + 1 if n > 1 else 1
    return [range(i, min(i + size, n)) for i in range(0, n, size)]


def audio_chain(
    kept: Sequence[tuple[int, int]], source_duration_ms: int, out_label: str, *, lead: str = ""
) -> list[str]:
    """Sample-accurate audio: one atrim per kept range, faded at cuts, then concatenated.

    Every decoded frame must reach the atrim of the range it belongs to. Handing each
    frame to all N atrims (one big `asplit`) costs O(N) filter calls per frame, which
    for 1000 ranges dominates the render. So the ranges are cut into about sqrt(N)
    batches: an `asplit` feeds one `aselect` gate per batch, which passes only frames
    overlapping that batch's span, and the gate's own `asplit` feeds the batch's
    atrims. A frame costs about 2 sqrt(N) calls. The ranges are sorted and disjoint, so
    only the range being written ever holds frames: the graph streams.

    `lead` is a chain applied to the source audio first (padding to the container clock).
    """
    n = len(kept)
    parts: list[str] = []
    head = "[0:a:0]" + (lead + "," if lead else "")
    src_of: dict[int, str] = {i: f"[s{i}]" for i in range(n)}
    batches = _batches(n)
    if n == 1:
        src_of = {0: head}
    elif len(batches) == 1:
        parts.append(head + f"asplit={n}" + "".join(src_of.values()))
    else:
        parts.append(head + f"asplit={len(batches)}" + "".join(f"[b{j}]" for j in range(len(batches))))
        for j, batch in enumerate(batches):
            lo, hi = kept[batch[0]][0], kept[batch[-1]][1]
            # Frames overlapping [lo, hi): end after lo and start before hi.
            gate = f"aselect='gt(t+samples_n/sample_rate,{_secs(lo)})*lt(t,{_secs(hi)})'"
            if len(batch) == 1:
                parts.append(f"[b{j}]{gate}{src_of[batch[0]]}")
            else:
                outs = "".join(src_of[i] for i in batch)
                parts.append(f"[b{j}]{gate},asplit={len(batch)}{outs}")
    for i, (start, end) in enumerate(kept):
        length = end - start
        fade = min(FADE_MS, length / 2)
        chain = [f"atrim=start={_secs(start)}:end={_secs(end)}", "asetpts=PTS-STARTPTS"]
        if start > 0:  # a cut (or the start of the edit) before this range
            chain.append(f"afade=t=in:st=0:d={_secs(fade)}")
        if end < source_duration_ms:  # a cut after it
            chain.append(f"afade=t=out:st={_secs(length - fade)}:d={_secs(fade)}")
        dst = f"[c{i}]" if n > 1 else f"[{out_label}]"
        parts.append(src_of[i] + ",".join(chain) + dst)
    if n > 1:
        parts.append("".join(f"[c{i}]" for i in range(n)) + f"concat=n={n}:v=0:a=1[{out_label}]")
    return parts


def _search(var: str, starts: Sequence[int], leaves: Sequence[str], lo: int, hi: int) -> str:
    """A balanced binary search over ranges [lo, hi): `leaves[i]` for the range holding `var`.

    ffmpeg's if() evaluates only the branch it takes, so a frame costs O(log N), not O(N).
    """
    if hi - lo == 1:
        return leaves[lo]
    mid = (lo + hi) // 2
    left = _search(var, starts, leaves, lo, mid)
    right = _search(var, starts, leaves, mid, hi)
    return f"if(lt({var},{_bound(starts[mid])}),{left},{right})"


def keep_expr(kept: Sequence[tuple[int, int]]) -> str:
    """1 for a frame time inside a kept range [s, e), else 0 (for `select`, variable t)."""
    leaves = [f"gte(t,{_bound(s)})*lt(t,{_bound(e)})" for s, e in kept]
    return _search("t", [s for s, _ in kept], leaves, 0, len(kept))


def shift_expr(kept: Sequence[tuple[int, int]]) -> str:
    """Seconds cut before the kept range holding T (for `setpts`; only kept frames reach it)."""
    leaves: list[str] = []
    offset = 0
    for s, e in kept:
        leaves.append(_secs(s - offset))
        offset += e - s
    return _search("T", [s for s, _ in kept], leaves, 0, len(kept))


def video_chain(plan: RenderPlan, out_label: str) -> str:
    """Frame-accurate video in one chain.

    `select` keeps exactly the frames stamped inside a kept range, and `setpts` moves
    each to its edited time (source time minus the cut time before it, one step per
    range). `fps` then makes the frame rate constant again (a join's gap or overlap is
    under a frame), `tpad` repeats the last frame so the video reaches the end, and the
    output's `-t` stops it at the edit's length.
    """
    assert plan.frame is not None and plan.fps is not None
    f = plan.frame
    rate = f"{plan.fps.numerator}/{plan.fps.denominator}"
    chain = [
        f"select='{keep_expr(plan.kept)}'",
        f"setpts='PTS-({shift_expr(plan.kept)})/TB'",
        # start_time=0: the video starts at 0 even if the first kept frame is later (a
        # range starting between frames, or a gap in a variable-rate source).
        f"fps=fps={rate}:start_time=0",
        # Repeat the last frame for ever (a video shorter than the audio); -t ends it.
        "tpad=stop_mode=clone:stop=-1",
    ]
    if plan.display_scale is not None:
        chain += [f"scale={plan.display_scale[0]}:{plan.display_scale[1]}", "setsar=1"]
    chain.append(f"crop={f.crop_w}:{f.crop_h}:(iw-{f.crop_w})/2:(ih-{f.crop_h})/2")
    if (f.crop_w, f.crop_h) != (f.out_w, f.out_h):
        chain.append(f"scale={f.out_w}:{f.out_h}:flags=lanczos")
    chain.append("setsar=1")
    if plan.hdr_mode == "tonemap":
        chain += tonemap_filters(plan)
    chain.append("format=yuv420p")
    if plan.burn_in is not None:
        chain += burn_in_filters(plan)
    return "[0:V:0]" + ",".join(chain) + f"[{out_label}]"


# ffprobe colour names -> zscale's.
_ZSCALE_PRIMARIES = {"bt2020": "2020", "bt709": "709"}
_ZSCALE_MATRIX = {"bt2020nc": "2020_ncl", "bt2020c": "2020_cl", "bt709": "709"}


def tonemap_filters(plan: RenderPlan) -> list[str]:
    """HLG or PQ -> SDR BT.709: linearise (zscale), tone-map (hable), back to BT.709."""
    assert plan.hdr_transfer is not None
    pin = _ZSCALE_PRIMARIES.get(plan.color_primaries or "", "2020")
    min_ = _ZSCALE_MATRIX.get(plan.color_space or "", "2020_ncl")
    return [
        f"zscale=tin={plan.hdr_transfer}:pin={pin}:min={min_}:t=linear:npl=100",
        "format=gbrpf32le",
        "zscale=p=709",
        "tonemap=tonemap=hable:desat=0",
        "zscale=t=709:m=709:r=tv",
    ]


def audio_lead(plan: RenderPlan) -> str:
    """Put the source audio on the container clock, as the transcript and timeline are.

    Sample counting (`N/SR`) makes decoded sample 0 time 0, `adelay` adds the silence
    before an audio stream that starts after the container does, and `apad` covers a
    timeline that runs past the end of the audio. So kept range [s, e) is always
    exactly e - s of audio.
    """
    chain = ["asetpts=N/SR/TB"]
    if plan.audio_offset_samples > 0:
        chain += [f"adelay=delays={plan.audio_offset_samples}S:all=1", "asetpts=N/SR/TB"]
    chain.append(f"apad=whole_dur={_secs(plan.source_duration_ms)}")
    return ",".join(chain)


def build_filtergraph(plan: RenderPlan) -> str:
    parts = audio_chain(plan.kept, plan.source_duration_ms, "a", lead=audio_lead(plan))
    if plan.fmt == "mp4":
        parts.append(video_chain(plan, "v"))
    return ";\n".join(parts) + "\n"


# --- Burned-in captions -------------------------------------------------------------

_SAFE_PATH = re.compile(r"[A-Za-z0-9/._-]+")


def _filter_path(path: Path) -> str:
    """A path safe to put in a filter graph unquoted (temp dirs always are)."""
    text = str(path)
    if not _SAFE_PATH.fullmatch(text):
        raise RenderError(f"unsafe path for a filter graph: {text!r}", permanent=True)
    return text


def burn_style(out_w: int, out_h: int) -> tuple[int, int, int, int]:
    """(max_chars, font_size, side_margin, bottom_margin) for an output size.

    Big enough to read on a phone, small enough that a full line fits: the font is
    about 5.5% of the height, capped so `max_chars` characters fit in 92% of the width.
    The margins keep the box inside the title-safe area.
    """
    portrait = out_h > out_w
    max_chars = BURN_MAX_CHARS_PORTRAIT if portrait else DEFAULT_MAX_CHARS
    by_height = out_h * 0.055
    by_width = out_w * 0.92 / (max_chars * 0.55)
    font = max(10, round(min(by_height, by_width)))
    return max_chars, font, round(out_w * 0.05), round(out_h * (0.08 if portrait else 0.06))


def _ass_time(ms: int) -> str:
    cs = ms // 10  # floor both ends, so cues that touch still don't overlap
    h, rem = divmod(cs, 360_000)
    m, rem = divmod(rem, 6000)
    s, c = divmod(rem, 100)
    return f"{h}:{m:02d}:{s:02d}.{c:02d}"


def _ass_text(line: str) -> str:
    # ASS has no escapes: `{` opens an override block and `\` starts a tag.
    return line.replace("\\", "\N{REVERSE SOLIDUS OPERATOR}").replace("{", "(").replace("}", ")")


def to_ass(cues: Sequence[Cue], out_w: int, out_h: int) -> str:
    """An ASS script: white text in a translucent black box, bottom centre."""
    _, font, side, bottom = burn_style(out_w, out_h)
    pad = max(2, round(font * 0.25))
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {out_w}",
        f"PlayResY: {out_h}",
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, "
        "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        # BorderStyle 3 draws an opaque box (in OutlineColour, here 40% transparent black).
        f"Style: Default,{BURN_FONT},{font},&H00FFFFFF,&H00FFFFFF,&H66000000,&H66000000,"
        f"0,0,0,0,100,100,0,0,3,{pad},0,2,{side},{side},{bottom},1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    for cue in cues:
        start, end = _ass_time(cue.start_ms), _ass_time(cue.end_ms)
        if start == end:
            continue  # shorter than a centisecond
        text = r"\N".join(_ass_text(t) for t in cue.lines)
        lines.append(f"Dialogue: 0,{start},{end},Default,,0,0,0,,{text}")
    return "\n".join(lines) + "\n"


def write_drawtext_cues(cues: Sequence[Cue], directory: Path) -> None:
    """The drawtext fallback reads each cue's text from a file (no escaping needed)."""
    directory.mkdir(parents=True, exist_ok=True)
    for i, cue in enumerate(cues):
        (directory / f"cue{i}.txt").write_text("\n".join(cue.lines), encoding="utf-8")
    (directory / "times.json").write_text(json.dumps([[c.start_ms, c.end_ms] for c in cues]))


def burn_in_filters(plan: RenderPlan) -> list[str]:
    assert plan.burn_in is not None and plan.frame is not None
    w, h = plan.frame.out_w, plan.frame.out_h
    if not plan.burn_with_drawtext:
        return [f"ass=filename={_filter_path(plan.burn_in)}"]
    _, font, _, bottom = burn_style(w, h)
    pad = max(2, round(font * 0.25))
    times = json.loads((plan.burn_in / "times.json").read_text())
    out = []
    for i, (start, end) in enumerate(times):
        path = _filter_path(plan.burn_in / f"cue{i}.txt")
        out.append(
            f"drawtext=textfile={path}:expansion=none:font={BURN_FONT}:fontsize={font}"
            f":fontcolor=white:box=1:boxcolor=black@0.6:boxborderw={pad}:line_spacing={pad}"
            f":x=(w-text_w)/2:y=h-text_h-{bottom}"
            f":enable='gte(t,{_secs(start)})*lt(t,{_secs(end)})'"
        )
    return out


# --- Running ffmpeg ------------------------------------------------------------------

ProgressFn = Callable[[float], Awaitable[None]]

# ffmpeg's messages for a filter graph that can't be built for this input.
_DETERMINISTIC = re.compile(
    r"Error (initializing|reinitializing|configuring) filter|Failed to configure (input|output) pad"
    r"|Invalid too big or non positive size|Error applying option|Error parsing (a )?filter"
    r"|No such filter|Error while parsing expression|Invalid (crop|scale) "
)


def render_timeout_s(source_duration_ms: int) -> float:
    return TIMEOUT_BASE_S + TIMEOUT_PER_SOURCE_S * source_duration_ms / 1000


def output_size_limit(plan: RenderPlan) -> int:
    """An upper bound on the output's size; ffmpeg's `-fs` stops writing past it."""
    seconds = plan.total_ms / 1000 + 1
    bits = AUDIO_BITRATE * 1.2 * seconds
    if plan.frame is not None:
        bits += _maxrate(plan.frame) * seconds + 2 * _maxrate(plan.frame)  # + the VBV buffer
    return int(bits / 8 * 1.25) + 4 * 1024 * 1024


def _maxrate(frame: Frame) -> int:
    return MAXRATE_HD if frame.out_w * frame.out_h <= 1920 * 1080 else MAXRATE_LARGE


def color_tag_args(plan: RenderPlan) -> list[str]:
    """Tag the colours: BT.709 after tone mapping; HLG/PQ when HDR is kept (no zscale)."""
    if plan.hdr_mode == "tonemap":
        return ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"]
    if plan.hdr_mode == "tag" and plan.hdr_transfer is not None:
        return ["-color_primaries", "bt2020", "-color_trc", plan.hdr_transfer, "-colorspace", "bt2020nc"]
    return []


async def render_args(src: Path, out: Path, graph_file: Path, plan: RenderPlan) -> list[str]:
    args = [
        FFMPEG,
        "-nostdin",
        "-hide_banner",
        "-v",
        "error",
        "-nostats",
        "-progress",
        "pipe:1",
        "-y",
        *ffmpeg_input_args(src),
        *(await filter_script_args(graph_file)),
    ]
    if plan.fmt == "mp4":
        assert plan.frame is not None
        rate = _maxrate(plan.frame)
        args += [
            "-map",
            "[v]",
            "-c:v",
            "libx264",
            "-preset",
            VIDEO_PRESET,
            "-crf",
            VIDEO_CRF,
            "-maxrate",
            str(rate),
            "-bufsize",
            str(2 * rate),
            "-profile:v",
            "high",
            *color_tag_args(plan),
        ]
    args += ["-map", "[a]", "-c:a", "aac", "-b:a", str(AUDIO_BITRATE)]
    if plan.channels is not None and plan.channels > 2:
        args += ["-ac", "2"]
    args += [
        # Nothing from the source's container travels: no metadata, chapters or extra streams.
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-sn",
        "-dn",
        "-movflags",
        "+faststart",
        "-t",
        _secs(plan.total_ms),
        "-fs",
        str(output_size_limit(plan)),
        "-f",
        "mp4",
        f"file:{out}",
    ]
    return args


async def run_ffmpeg(
    args: Sequence[str], *, timeout_s: float, total_ms: int, on_progress: ProgressFn | None = None
) -> None:
    """Run ffmpeg with `-progress pipe:1`, reporting out_time as a fraction of `total_ms`.

    Killed on timeout (TimeoutError) or cancellation, like `cutline_core.media.run_process`.
    A non-zero exit raises RenderError with the end of stderr.
    """
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert proc.stdout is not None and proc.stderr is not None
    stdout, stderr = proc.stdout, proc.stderr
    tail = bytearray()

    async def drain_stderr() -> None:
        while chunk := await stderr.read(1 << 14):
            tail.extend(chunk)
            del tail[:-STDERR_TAIL_BYTES]

    async def read_progress() -> None:
        while line := await stdout.readline():
            key, _, value = line.decode(errors="replace").strip().partition("=")
            # out_time_ms is in microseconds too (an old ffmpeg naming slip).
            if key in ("out_time_us", "out_time_ms") and on_progress is not None and total_ms > 0:
                with contextlib.suppress(ValueError):
                    await on_progress(int(value) / 1000 / total_ms)

    readers = [asyncio.ensure_future(drain_stderr()), asyncio.ensure_future(read_progress())]
    try:
        async with asyncio.timeout(timeout_s):
            await asyncio.gather(*readers)
            code = await proc.wait()
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        for task in readers:
            task.cancel()
        await asyncio.gather(*readers, return_exceptions=True)
        await proc.wait()
        raise
    if code != 0:
        text = tail.decode(errors="replace")
        # A filter graph ffmpeg refuses (a bad size, crop or option for this input) fails
        # the same way every time: retrying can't help.
        permanent = _DETERMINISTIC.search(text) is not None
        raise RenderError(f"ffmpeg exited {code}: {text[-1000:]}", permanent=permanent)


# --- Verification (C4) ---------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class OutputFacts:
    duration_ms: int  # the file's duration
    audio_ms: int  # the audio track's duration
    video_ms: float | None
    width: int | None
    height: int | None
    size_bytes: int


async def verify_output(path: Path, plan: RenderPlan) -> OutputFacts:
    """Check the rendered file against the plan; RenderError(permanent) if it doesn't match.

    C4: decoded audio within 10 ms of the timeline's total; video (mp4) within one frame.
    The streams must be exactly what the format promises, at the planned size.
    """
    size = (await asyncio.to_thread(path.stat)).st_size
    data = await ffprobe_json(path)
    streams = [s for s in data.get("streams") or () if isinstance(s, Mapping)]
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    video = [s for s in streams if s.get("codec_type") == "video"]

    def mismatch(why: str) -> RenderError:
        return RenderError(f"C4 check failed: {why}", permanent=True, user_message=MISMATCH_MESSAGE)

    if len(audio) != 1 or audio[0].get("codec_name") != "aac":
        raise mismatch(f"expected one AAC audio stream, got {[s.get('codec_name') for s in audio]}")
    # The audio track's duration (the mp4 edit list: what players play) must match the
    # edit. A decoder that ignores the edit list's end also plays the encoder's padding,
    # at most one AAC frame of silence after the end, so the decoded audio may run on by
    # that much, never more, and is never shorter.
    try:
        audio_ms = round(float(audio[0]["duration"]) * 1000)
        rate = int(audio[0]["sample_rate"])
    except (KeyError, ValueError):
        raise mismatch("the audio stream has no duration") from None
    if abs(audio_ms - plan.total_ms) > AUDIO_TOLERANCE_MS:
        raise mismatch(f"audio is {audio_ms} ms, the edit is {plan.total_ms} ms")
    decoded_ms = await measure_audio_ms(path, cap_ms=plan.total_ms + 5000)
    padding_ms = AAC_FRAME_SAMPLES * 1000 / rate
    if (
        not plan.total_ms - AUDIO_TOLERANCE_MS
        <= decoded_ms
        <= plan.total_ms + padding_ms + AUDIO_TOLERANCE_MS
    ):
        raise mismatch(f"decoded audio is {decoded_ms} ms, the edit is {plan.total_ms} ms")
    video_ms: float | None = None
    width = height = None
    if plan.fmt == "mp4":
        assert plan.frame is not None
        if len(video) != 1 or video[0].get("codec_name") != "h264":
            raise mismatch(f"expected one H.264 video stream, got {[s.get('codec_name') for s in video]}")
        width, height = int(video[0].get("width") or 0), int(video[0].get("height") or 0)
        if (width, height) != (plan.frame.out_w, plan.frame.out_h):
            raise mismatch(f"picture is {width}x{height}, planned {plan.frame.out_w}x{plan.frame.out_h}")
        try:
            video_ms = float(video[0]["duration"]) * 1000
        except (KeyError, ValueError):
            raise mismatch("the video stream has no duration") from None
        # One frame, plus a millisecond for the container's timestamp rounding.
        if abs(video_ms - plan.total_ms) > plan.frame_ms + 1:
            raise mismatch(f"video is {video_ms:.1f} ms, the edit is {plan.total_ms} ms")
    elif video:
        raise mismatch("an m4a export has a video stream")
    # The file's own duration (the longest track) obeys the same bound as its tracks.
    fmt = data.get("format")
    container = _seconds(fmt.get("duration")) if isinstance(fmt, Mapping) else None
    if container is None:
        raise mismatch("the file has no duration")
    duration_ms = round(container * 1000)
    allowed = plan.frame_ms + 1 if plan.fmt == "mp4" else AUDIO_TOLERANCE_MS
    if abs(container * 1000 - plan.total_ms) > allowed:
        raise mismatch(f"the file is {container * 1000:.1f} ms, the edit is {plan.total_ms} ms")
    return OutputFacts(duration_ms, audio_ms, video_ms, width, height, size)


# --- The handler ---------------------------------------------------------------------


def export_id_from_payload(payload: Mapping[str, Any]) -> UUID:
    """The payload is exactly {"export_id": "<uuid>"} (ExportJobPayload)."""
    raw = payload.get("export_id")
    try:
        return UUID(str(raw))
    except ValueError:
        raise PermanentJobError(f"job payload has no valid export_id: {raw!r}") from None


async def publish_export(conn: Conn, export: ExportRow) -> None:
    """Publish an ExportEvent to the owner (delivered when `conn` commits)."""
    event = ExportEvent(type="export", export=export.to_model())
    await queue.publish_event(conn, export.owner_id, ServerEvent(event))


async def fail_export(conn: Conn, export_id: UUID, message: str) -> ExportRow | None:
    failed = await exports_worker.mark_failed(conn, export_id, message)
    if failed is not None:
        await publish_export(conn, failed)
    return failed


@dataclass(frozen=True, slots=True)
class Prepared:
    timeline: Timeline
    words: list[EditedWord]  # the kept words in edited time
    cues: list[Cue]  # captions with the default line length, for edit.vtt and the sidecar


def prepare(export: ExportRow, inp: RenderInput | None) -> Prepared | str:
    """Check the inputs and compute the timeline and captions; a user-safe message if unusable."""
    if inp is None:
        return MISSING_MESSAGE
    if inp.media_state != "ready" or inp.media_duration_ms is None or inp.transcript_id is None:
        return NOT_READY_MESSAGE
    if export.format == "mp4" and not inp.media_has_video:
        return NO_VIDEO_MESSAGE
    cuts = [c.to_timeline() for c in inp.cuts]
    try:
        timeline = compute_timeline([w.timing() for w in inp.words], inp.media_duration_ms, cuts)
    except TimelineError as exc:
        log.error("export %s: the stored edit or words are invalid: %s", export.id, exc)
        return FAILED_MESSAGE
    if timeline.total_ms <= 0:
        return EMPTY_MESSAGE
    words = edited_words(inp.words, timeline, cuts)
    return Prepared(timeline=timeline, words=words, cues=build_cues(words))


async def _fail_permanently(ctx: JobContext, export_id: UUID, message: str, why: str) -> PermanentJobError:
    async with ctx.pool.acquire() as conn, conn.transaction():
        await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
        await fail_export(conn, export_id, message)
    log.info("export %s failed: %s", export_id, why)
    return PermanentJobError(message)


def _progress_reporter(ctx: JobContext) -> ProgressFn:
    """Throttled, fenced progress (capped below 1.0). A lost lease stops the job."""
    last = [-math.inf]

    async def report(fraction: float) -> None:
        now = asyncio.get_running_loop().time()
        if now - last[0] < PROGRESS_INTERVAL_S:
            return
        last[0] = now
        try:
            async with ctx.pool.acquire() as conn:
                await queue.set_progress(
                    conn, ctx.job.id, worker_id=ctx.worker_id, progress=min(max(fraction, 0.0), PROGRESS_CAP)
                )
        except queue.LeaseLostError:
            raise
        except Exception as exc:  # cosmetic
            log.warning("export: could not record progress for job %s: %s", ctx.job.id, exc)

    return report


async def export_handler(ctx: JobContext) -> None:
    """Render one export and make it ready. Safe to repeat (C2) and to kill (C10)."""
    export_id = export_id_from_payload(ctx.job.payload)

    problem: str | None = None
    async with ctx.pool.acquire() as conn, conn.transaction():
        await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
        export = await exports_worker.get_export(conn, export_id, for_update=True)
        if export is None:
            raise PermanentJobError(f"export {export_id} does not exist")
        if export.state in ("ready", "failed"):
            log.info("export %s is already %s; nothing to do", export_id, export.state)
            return
        inp = await exports_worker.render_input(conn, export.project_id, export.revision)
        prepared = prepare(export, inp)
        if isinstance(prepared, str):
            problem = prepared
            await fail_export(conn, export_id, problem)
        elif export.state == "queued":
            started = await exports_worker.start_rendering(conn, export_id)
            assert started is not None
            export = started
            await publish_export(conn, export)
    if problem is not None:
        raise PermanentJobError(problem)
    assert inp is not None and not isinstance(prepared, str)

    try:
        facts = await _render_and_upload(ctx, export, inp, prepared)
    except RenderError as exc:
        if exc.permanent:
            raise await _fail_permanently(ctx, export_id, exc.user_message, str(exc)) from exc
        raise
    if facts is None:
        return

    async with ctx.pool.acquire() as conn, conn.transaction():
        await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
        ready = await exports_worker.mark_ready(conn, export_id, facts)
        if ready is None:
            log.info("export %s left 'rendering' while we worked; not marking it ready", export_id)
            return
        await publish_export(conn, ready)
    try:
        async with ctx.pool.acquire() as conn:
            await queue.set_progress(conn, ctx.job.id, worker_id=ctx.worker_id, progress=1.0)
    except Exception as exc:  # cosmetic; the job completes either way
        log.warning("export: could not record final progress for job %s: %s", ctx.job.id, exc)
    log.info(
        "export %s ready: %s, %d ms, %d bytes%s",
        export_id,
        export.format,
        facts.duration_ms,
        facts.size_bytes,
        f", {facts.width}x{facts.height}" if facts.width else "",
    )


async def _check_disk(directory: Path, need: int) -> None:
    free = (await asyncio.to_thread(shutil.disk_usage, directory)).free
    if free < need:
        # Retryable: another job may free the space.
        raise RenderError(f"not enough temp disk: {free} bytes free, {need} needed")


async def _render_and_upload(
    ctx: JobContext, export: ExportRow, inp: RenderInput, prepared: Prepared
) -> ReadyFacts | None:
    timeline = prepared.timeline
    assert inp.media_duration_ms is not None
    p, e = export.project_id, export.id
    vtt = to_webvtt(prepared.cues).encode()
    sidecar: tuple[str, bytes, str] | None = None
    if export.captions == "vtt":
        sidecar = (export_captions_key(p, e, "vtt"), vtt, CAPTIONS_CONTENT_TYPE["vtt"])
    elif export.captions == "srt":
        srt = to_srt(prepared.cues).encode()
        sidecar = (export_captions_key(p, e, "srt"), srt, CAPTIONS_CONTENT_TYPE["srt"])

    work = Path(await asyncio.to_thread(tempfile.mkdtemp, prefix="cutline-export-", dir=_work_root()))
    try:
        src, out, graph_file = work / "source", work / f"media.{export.format}", work / "graph.txt"
        # Bound the temp disk: room for the source now, then for the output (whose size
        # `-fs` caps) once the picture size is known. faststart rewrites the file in place.
        await _check_disk(work, inp.media_size_bytes + DISK_MARGIN_BYTES)
        await ctx.storage.download_to_file(inp.media_storage_key, src)
        try:
            source = parse_source(await ffprobe_json(src))
        except (RenderError, ValueError) as exc:
            raise RenderError(f"source unreadable: {exc}", permanent=True) from exc
        plan = await make_plan(export, timeline, inp.media_duration_ms, source, prepared, work)
        await _check_disk(work, output_size_limit(plan) + DISK_MARGIN_BYTES)
        await asyncio.to_thread(graph_file.write_text, build_filtergraph(plan))
        args = await render_args(src, out, graph_file, plan)
        log.info("export %s: rendering %d kept ranges, %d ms", e, len(plan.kept), plan.total_ms)
        await run_ffmpeg(
            args,
            timeout_s=render_timeout_s(inp.media_duration_ms),
            total_ms=plan.total_ms,
            on_progress=_progress_reporter(ctx),
        )
        facts = await verify_output(out, plan)
        if not await _still_ours(ctx, e):
            return None
        media_key = export_media_key(p, e, export.format)
        await ctx.storage.upload_file(out, media_key, content_type=EXPORT_MEDIA_CONTENT_TYPE[export.format])
        vtt_key = export_vtt_key(p, e)
        await ctx.storage.put_bytes(vtt_key, vtt, content_type=CAPTIONS_CONTENT_TYPE["vtt"])
        if sidecar is not None:
            await ctx.storage.put_bytes(sidecar[0], sidecar[1], content_type=sidecar[2])
    finally:
        # Off the event loop, and shielded so a second cancel can't leave the dir behind.
        await asyncio.shield(asyncio.to_thread(shutil.rmtree, work, ignore_errors=True))
    return ReadyFacts(
        storage_key=media_key,
        vtt_key=vtt_key,
        captions_key=sidecar[0] if sidecar else None,
        duration_ms=facts.duration_ms,
        size_bytes=facts.size_bytes,
        width=facts.width,
        height=facts.height,
    )


def _work_root() -> str:
    """The temp root, if its path is safe to name in a filter graph; else /tmp."""
    root = tempfile.gettempdir()
    return root if _SAFE_PATH.fullmatch(root) else "/tmp"


async def _still_ours(ctx: JobContext, export_id: UUID) -> bool:
    """Fenced check right before uploading: this worker holds the job, the export is rendering.

    A worker that stalled past its lease (and was replaced) raises LeaseLostError here
    instead of overwriting the objects of an export another run has made ready.
    """
    async with ctx.pool.acquire() as conn, conn.transaction():
        await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
        row = await exports_worker.get_export(conn, export_id)
    if row is None or row.state != "rendering":
        log.info("export %s is %s; not uploading", export_id, row.state if row else "gone")
        return False
    return True


async def make_plan(
    export: ExportRow,
    timeline: Timeline,
    source_duration_ms: int,
    source: SourceInfo,
    prepared: Prepared,
    work: Path,
) -> RenderPlan:
    frame: Frame | None = None
    burn: Path | None = None
    drawtext = False
    hdr_mode: Literal["tonemap", "tag"] | None = None
    if source.audio_offset_s * 1000 > MAX_AUDIO_OFFSET_MS:
        raise RenderError(
            f"audio starts {source.audio_offset_s:.3f} s after the container",
            permanent=True,
            user_message=AUDIO_OFFSET_MESSAGE,
        )
    if export.format == "mp4":
        if not source.has_video or source.width is None or source.height is None:
            raise RenderError("the source has no video stream", permanent=True, user_message=NO_VIDEO_MESSAGE)
        frame = frame_for(source.width, source.height, export.aspect)
        if not (0 < frame.crop_w <= source.width and 0 < frame.crop_h <= source.height):
            raise RenderError(f"bad crop {frame} of {source.width}x{source.height}", permanent=True)
        if source.hdr_transfer is not None:
            hdr_mode = "tonemap" if "zscale" in await ffmpeg_filters() else "tag"
        if export.captions == "burn_in":
            # Lines as long as the picture's width allows (same words, same C5 guarantees).
            max_chars, *_ = burn_style(frame.out_w, frame.out_h)
            burn_cues = build_cues(prepared.words, max_chars=max_chars)
            filters = await ffmpeg_filters()
            if "ass" in filters:
                burn = work / "captions.ass"
                await asyncio.to_thread(
                    burn.write_text, to_ass(burn_cues, frame.out_w, frame.out_h), encoding="utf-8"
                )
            elif "drawtext" in filters:
                burn, drawtext = work / "cues", True
                await asyncio.to_thread(write_drawtext_cues, burn_cues, burn)
            else:
                raise RenderError(
                    "no ass or drawtext filter", permanent=True, user_message=NO_BURN_IN_MESSAGE
                )
    return RenderPlan(
        fmt=export.format,
        kept=timeline.kept,
        total_ms=timeline.total_ms,
        source_duration_ms=source_duration_ms,
        frame=frame,
        fps=source.fps if frame is not None else None,
        channels=source.channels,
        burn_in=burn,
        burn_with_drawtext=drawtext,
        audio_offset_samples=round(source.audio_offset_s * (source.sample_rate or 48000)),
        display_scale=source.display_scale if frame is not None else None,
        hdr_transfer=source.hdr_transfer if frame is not None else None,
        hdr_mode=hdr_mode,
        color_primaries=source.color_primaries,
        color_space=source.color_space,
    )


# --- Dead letter ----------------------------------------------------------------------


async def on_export_dead(conn: Conn, job: Job) -> None:
    """queue on_dead hook: a dead export job fails its export if it isn't ready (C10 liveness)."""
    export_id = await exports_worker.export_id_of_job(conn, job.id)
    if export_id is None:
        return
    failed = await fail_export(conn, export_id, FAILED_MESSAGE)
    if failed is not None:
        log.warning("export job %s is dead; export %s marked failed", job.id, export_id)
