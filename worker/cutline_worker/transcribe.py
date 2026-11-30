"""Chunked faster-whisper transcription with word timestamps. Owned by Track C (worker media).

Import faster_whisper inside functions only, never at module import time, so tests and
the api never load the model.

Pipeline for one media file:

1. Decode the source once to raw 16 kHz mono s16le PCM in the job's temp dir (about
   115 MB per hour on disk; never all in memory), on the container clock: sample 0 is
   container time 0, whenever the audio itself starts (docs/timeline.md, "Clock").
2. Find silences with ffmpeg's silencedetect and plan chunks of 30-120 s that end in
   the middle of a silence (`plan_chunks`).
3. Read one chunk at a time, transcribe it in a thread (so the event loop, and the
   runner's heartbeat, keep going), and shift its word times by the chunk offset.
4. Normalize the words so they pass docs/timeline.md's validation (`normalize_words`).
5. Write the transcript and all of its words in one transaction keyed on the job id,
   and only after that commits, mark the media "ready".

"ready" means the transcript is written. Peaks are a separate job and may land
before or after; peaks_url appears in whichever MediaEvent follows them.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import math
import re
import tempfile
import threading
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

import numpy as np
import numpy.typing as npt

from cutline_core import queue
from cutline_core.db import Conn
from cutline_core.media import (
    FFMPEG,
    PROTOCOL_ARGS,
    MediaCheckError,
    audio_decode_args,
    check_decoded_length,
    decode_limit_args,
    ffmpeg_input_args,
    run_process,
)
from cutline_core.models.jobs import Job
from cutline_core.queries import media_worker, transcripts
from cutline_core.queries.transcripts import WordRow
from cutline_core.queue import Handler, JobContext, PermanentJobError
from cutline_core.settings import Settings
from cutline_core.timeline import Word, compute_timeline
from cutline_worker.probe import (
    fail_media,
    fail_media_of_dead_job,
    file_size,
    media_id_from_payload,
    publish_media,
)

log = logging.getLogger(__name__)

SAMPLE_RATE = 16000
SAMPLES_PER_MS = SAMPLE_RATE // 1000
CHUNK_MIN_MS = 30_000
CHUNK_TARGET_MS = 60_000
CHUNK_MAX_MS = 120_000
SILENCE_NOISE_DB = -35
SILENCE_MIN_S = 0.3
FFMPEG_TIMEOUT_S = 30 * 60.0

FAILED_MESSAGE = "We couldn't transcribe this file."


# --- The transcriber -------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class RawWord:
    """A word as the model gives it: seconds relative to the audio it was handed."""

    text: str
    start_s: float
    end_s: float
    probability: float | None = None


@dataclass(frozen=True, slots=True)
class ChunkTranscript:
    words: list[RawWord]
    language: str | None


class Transcriber(Protocol):
    @property
    def model_name(self) -> str: ...

    def transcribe(self, audio: npt.NDArray[np.float32]) -> ChunkTranscript:
        """Transcribe 16 kHz mono float32 audio. Blocking; called from a worker thread."""
        ...


class FasterWhisperTranscriber:
    """faster-whisper on CPU, word timestamps and VAD on. The model loads on first use."""

    def __init__(self, model_name: str, compute_type: str, *, device: str = "cpu") -> None:
        self._model_name = model_name
        self._compute_type = compute_type
        self._device = device
        self._model: Any = None
        self._lock = threading.Lock()

    @property
    def model_name(self) -> str:
        return self._model_name

    def _load(self) -> Any:
        with self._lock:
            if self._model is None:
                from faster_whisper import WhisperModel

                log.info("loading whisper model %s (%s)", self._model_name, self._compute_type)
                self._model = WhisperModel(
                    self._model_name, device=self._device, compute_type=self._compute_type
                )
            return self._model

    def transcribe(self, audio: npt.NDArray[np.float32]) -> ChunkTranscript:
        model = self._load()
        language = "en" if self._model_name.endswith(".en") else None
        segments, info = model.transcribe(
            audio,
            language=language,
            word_timestamps=True,
            vad_filter=True,
            beam_size=5,
            condition_on_previous_text=False,
        )
        words: list[RawWord] = []
        for segment in segments:  # a generator: decoding happens here
            for w in segment.words or ():
                words.append(RawWord(str(w.word), float(w.start), float(w.end), float(w.probability)))
        return ChunkTranscript(words=words, language=str(info.language) if info.language else None)


_TRANSCRIBERS: dict[tuple[str, str], FasterWhisperTranscriber] = {}


def default_transcriber(settings: Settings) -> Transcriber:
    """One FasterWhisperTranscriber per (model, compute type) per process."""
    key = (settings.whisper_model, settings.whisper_compute_type)
    if key not in _TRANSCRIBERS:
        _TRANSCRIBERS[key] = FasterWhisperTranscriber(*key)
    return _TRANSCRIBERS[key]


# --- Audio and chunking ----------------------------------------------------------


async def decode_pcm(src: Path, dest: Path, *, duration_ms: int, timeout_s: float = FFMPEG_TIMEOUT_S) -> int:
    """Decode the first audio stream to raw 16 kHz mono s16le. Returns its length in ms.

    Sample 0 is container time 0 (`audio_decode_args` pads a late audio start with
    silence; docs/timeline.md, "Clock"), so a time read off this file, or off a chunk
    of it plus the chunk's offset, is already a container time.

    The decode stops just after the probed `duration_ms`, so a container that lies
    about its length can't fill the disk (C7); the caller checks the result.
    """
    args = [
        FFMPEG,
        "-nostdin",
        "-v",
        "error",
        "-y",
        *ffmpeg_input_args(src),
        *audio_decode_args(SAMPLE_RATE),
        *decode_limit_args(duration_ms),
        f"file:{dest}",
    ]
    code, _, stderr = await run_process(args, timeout_s=timeout_s)
    if code != 0:
        raise RuntimeError(f"ffmpeg decode failed ({code}): {stderr.decode(errors='replace')[-500:]}")
    return await file_size(dest) // 2 // SAMPLES_PER_MS


_SILENCE_START = re.compile(rb"silence_start: (-?[0-9.]+)")
_SILENCE_END = re.compile(rb"silence_end: (-?[0-9.]+)")


def parse_silences(stderr: bytes, duration_ms: int) -> list[tuple[int, int]]:
    """silencedetect log lines -> [(start_ms, end_ms)], clamped to the media."""
    out: list[tuple[int, int]] = []
    start: int | None = None
    for line in stderr.splitlines():
        if m := _SILENCE_START.search(line):
            start = max(0, round(float(m.group(1)) * 1000))
        elif (m := _SILENCE_END.search(line)) and start is not None:
            end = min(duration_ms, round(float(m.group(1)) * 1000))
            if end > start:
                out.append((start, end))
            start = None
    if start is not None and start < duration_ms:
        out.append((start, duration_ms))
    return out


async def detect_silences(
    pcm: Path, duration_ms: int, *, timeout_s: float = FFMPEG_TIMEOUT_S
) -> list[tuple[int, int]]:
    args = [
        FFMPEG,
        "-nostdin",
        "-hide_banner",
        "-nostats",
        *PROTOCOL_ARGS,
        "-format_whitelist",
        "s16le",
        "-f",
        "s16le",
        "-ar",
        str(SAMPLE_RATE),
        "-ac",
        "1",
        "-i",
        f"file:{pcm}",
        "-af",
        f"silencedetect=noise={SILENCE_NOISE_DB}dB:d={SILENCE_MIN_S}",
        "-f",
        "null",
        "-",
    ]
    code, _, stderr = await run_process(args, timeout_s=timeout_s)
    if code != 0:
        raise RuntimeError(f"ffmpeg silencedetect failed ({code})")
    return parse_silences(stderr, duration_ms)


def plan_chunks(
    duration_ms: int,
    silences: Sequence[tuple[int, int]],
    *,
    min_ms: int = CHUNK_MIN_MS,
    target_ms: int = CHUNK_TARGET_MS,
    max_ms: int = CHUNK_MAX_MS,
) -> list[tuple[int, int]]:
    """Split [0, duration_ms) into contiguous chunks of at most max_ms.

    Each cut is the midpoint of the longest silence whose midpoint falls between
    min_ms and max_ms after the chunk start (ties go to the one nearest target_ms).
    With no silence in that window the chunk is cut hard at max_ms. The window never
    reaches closer than min_ms to the end of the file, and when what is left is
    shorter than max_ms + min_ms a hard cut splits it in half, so no chunk is ever
    shorter than min_ms (unless the whole file is).
    """
    if duration_ms <= 0:
        return []
    mids = sorted(((a + b) // 2, b - a) for a, b in silences if b > a)
    chunks: list[tuple[int, int]] = []
    start = 0
    while duration_ms - start > max_ms:
        left = duration_ms - start
        lo, hi, aim = start + min_ms, min(start + max_ms, duration_ms - min_ms), start + target_ms
        best: tuple[int, int] | None = None  # (midpoint, length)
        for mid, length in mids:
            if mid < lo:
                continue
            if mid > hi:
                break
            if best is None or (length, -abs(mid - aim)) > (best[1], -abs(best[0] - aim)):
                best = (mid, length)
        if best is not None:
            cut = best[0]
        else:
            cut = start + left // 2 if left < max_ms + min_ms else start + max_ms
        chunks.append((start, cut))
        start = cut
    chunks.append((start, duration_ms))
    return chunks


def read_chunk(pcm: Path, start_ms: int, end_ms: int) -> npt.NDArray[np.float32]:
    """Samples [start_ms, end_ms) of the raw PCM file as float32 in [-1, 1)."""
    with pcm.open("rb") as f:
        f.seek(start_ms * SAMPLES_PER_MS * 2)
        data = f.read((end_ms - start_ms) * SAMPLES_PER_MS * 2)
    samples = np.frombuffer(data[: len(data) - len(data) % 2], dtype="<i2")
    return (samples.astype(np.float32) / 32768.0).astype(np.float32)


# --- Normalization ---------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class TimedWord:
    """A word in absolute media time (ms, possibly fractional) before normalization."""

    text: str
    start_ms: float
    end_ms: float
    confidence: float | None = None


@dataclass
class NormalizeReport:
    dropped_empty: int = 0
    dropped_bad_time: int = 0
    dropped_out_of_range: int = 0
    clamped: int = 0
    swapped: int = 0
    reordered: bool = False
    overlaps_fixed: int = 0
    zero_length: int = 0
    confidence_fixed: int = 0
    notes: list[str] = field(default_factory=list)

    def changed(self) -> bool:
        return any(
            (
                self.dropped_empty,
                self.dropped_bad_time,
                self.dropped_out_of_range,
                self.clamped,
                self.swapped,
                self.reordered,
                self.overlaps_fixed,
                self.confidence_fixed,
            )
        )


def normalize_words(words: Sequence[TimedWord], duration_ms: int) -> tuple[list[WordRow], NormalizeReport]:
    """Make model output satisfy docs/timeline.md's word rules, repairing instead of rejecting.

    The rules: integer ms; indices 0..n-1 in order; 0 <= start <= end <= duration;
    each word starts at or after the previous one's end (touching is fine).

    Repairs, in order: remove NUL characters, strip text and drop empty words; drop
    words with a non-finite time; round to integer ms; swap a reversed start/end;
    drop words that start at or after the end of the media; clamp into
    [0, duration]; stable-sort by (start, end); split an overlap with the previous
    word at its midpoint (the previous word ends and this one starts there);
    clamp confidence into [0, 1]. Zero-length words are allowed by the rules and
    kept, but counted.
    """
    report = NormalizeReport()
    staged: list[tuple[int, int, str, float | None]] = []
    for w in words:
        text = w.text.replace("\x00", "").strip()
        if not text:
            report.dropped_empty += 1
            continue
        if not (math.isfinite(w.start_ms) and math.isfinite(w.end_ms)):
            report.dropped_bad_time += 1
            continue
        start, end = round(w.start_ms), round(w.end_ms)
        if end < start:
            start, end = end, start
            report.swapped += 1
        if start >= duration_ms:
            report.dropped_out_of_range += 1
            continue
        cs, ce = min(max(start, 0), duration_ms), min(max(end, 0), duration_ms)
        if (cs, ce) != (start, end):
            report.clamped += 1
        conf = w.confidence
        if conf is not None and not (math.isfinite(conf) and 0.0 <= conf <= 1.0):
            conf = None if not math.isfinite(conf) else min(max(conf, 0.0), 1.0)
            report.confidence_fixed += 1
        staged.append((cs, ce, text, conf))

    ordered = sorted(staged, key=lambda t: (t[0], t[1]))
    report.reordered = ordered != staged

    out: list[list[Any]] = []
    for start, end, text, conf in ordered:
        if out and start < out[-1][1]:
            prev = out[-1]
            boundary = max(prev[0], start + (prev[1] - start) // 2)
            prev[1] = boundary
            start = boundary
            end = max(end, start)
            report.overlaps_fixed += 1
        out.append([start, end, text, conf])

    rows = [
        WordRow(index=i, text=t, start_ms=s, end_ms=e, confidence=c) for i, (s, e, t, c) in enumerate(out)
    ]
    report.zero_length = sum(1 for r in rows if r.end_ms == r.start_ms)
    return rows, report


def validate_words(rows: Sequence[WordRow], duration_ms: int) -> None:
    """Run the shared timeline's own validation (raises TimelineError on a bad word)."""
    compute_timeline([Word(r.index, r.start_ms, r.end_ms) for r in rows], duration_ms, [])


# --- Whole file ------------------------------------------------------------------

# Called after each chunk with (chunks done, chunk count). May be async.
ProgressCallback = Callable[[int, int], Awaitable[None] | None]


@dataclass(frozen=True, slots=True)
class FileTranscript:
    words: list[WordRow]
    language: str | None
    chunks: list[tuple[int, int]]
    report: NormalizeReport


async def transcribe_file(
    src: Path,
    *,
    duration_ms: int,
    transcriber: Transcriber,
    workdir: Path,
    on_progress: ProgressCallback | None = None,
) -> FileTranscript:
    """Decode, chunk at silences, transcribe each chunk, stitch and normalize."""
    pcm = workdir / "audio.s16"
    decoded_ms = await decode_pcm(src, pcm, duration_ms=duration_ms)
    check_decoded_length(decoded_ms, duration_ms)
    # Trust the probe's duration for the bounds (that is what the timeline uses);
    # the decode may be a few ms shorter or longer.
    span_ms = min(decoded_ms, duration_ms) if decoded_ms > 0 else 0
    silences = await detect_silences(pcm, span_ms) if span_ms > CHUNK_MAX_MS else []
    chunks = plan_chunks(span_ms, silences)

    timed: list[TimedWord] = []
    language: str | None = None
    for i, (c_start, c_end) in enumerate(chunks):
        audio = await asyncio.to_thread(read_chunk, pcm, c_start, c_end)
        # Cancelling the job here cancels the await, not the thread: the model call
        # keeps running until this chunk ends, and its result is then discarded.
        # Nothing is written before every chunk is done, so that is safe.
        result = await asyncio.to_thread(transcriber.transcribe, audio)
        language = language or result.language
        for w in result.words:
            # Keep each chunk's words inside the chunk so chunks can't overlap, and
            # drop a word that starts at or after the chunk's end.
            if not c_start + w.start_s * 1000 < c_end:
                continue
            s = max(c_start + w.start_s * 1000, c_start)
            e = min(max(c_start + w.end_s * 1000, c_start), c_end)
            timed.append(TimedWord(w.text, s, e, w.probability))
        if on_progress is not None:
            pending = on_progress(i + 1, len(chunks))
            if inspect.isawaitable(pending):
                await pending

    rows, report = normalize_words(timed, duration_ms)
    return FileTranscript(words=rows, language=language, chunks=chunks, report=report)


# --- The job handler -------------------------------------------------------------

TranscriberFactory = Callable[[Settings], Transcriber]


# Per-chunk progress stops here; 1.0 is written only once the transcript has committed.
CHUNK_PROGRESS_CAP = 0.95


def _report_progress(ctx: JobContext, media_id: object) -> ProgressCallback:
    """Per chunk: Job.progress through queue.set_progress (fenced, throttled, JobEvent).

    A lost lease (LeaseLostError) stops the job; any other error only skips this
    update, because progress is cosmetic and must not fail a transcription.
    """

    async def progress(done: int, total: int) -> None:
        log.info("transcribe: media %s chunk %d/%d", media_id, done, total)
        try:
            async with ctx.pool.acquire() as conn:
                await queue.set_progress(
                    conn, ctx.job.id, worker_id=ctx.worker_id, progress=min(done / total, CHUNK_PROGRESS_CAP)
                )
        except queue.LeaseLostError:
            raise
        except Exception as exc:
            log.warning("transcribe: could not record progress for job %s: %s", ctx.job.id, exc)

    return progress


def make_transcribe_handler(get_transcriber: TranscriberFactory = default_transcriber) -> Handler:
    async def transcribe_handler(ctx: JobContext) -> None:
        """Transcribe, then write the transcript, its words and "ready" in one transaction."""
        media_id = media_id_from_payload(ctx.job.payload)
        async with ctx.pool.acquire() as conn:
            media = await media_worker.get_media(conn, media_id)
            existing = await transcripts.get_by_job(conn, ctx.job.id)
        if media is None:
            raise PermanentJobError(f"media {media_id} does not exist")
        if media.state in ("failed", "ready"):
            log.info("transcribe: media %s is already %s; nothing to do", media_id, media.state)
            return
        if media.state != "transcribing" or media.duration_ms is None:
            raise RuntimeError(f"media {media_id} is {media.state!r}, not ready to transcribe")

        if existing is None:
            try:
                await _transcribe_and_store(ctx, media, get_transcriber(ctx.settings))
            except PermanentJobError:
                raise
            except MediaCheckError as exc:
                log.info("transcribe: media %s rejected: %s", media_id, exc.code)
                async with ctx.pool.acquire() as conn, conn.transaction():
                    await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
                    await fail_media(conn, ctx.storage, media_id, exc.message)
                raise PermanentJobError(exc.message) from exc
            # Any other error propagates: the runner retries it, and when the job dies on
            # its last attempt `on_transcribe_dead` fails the media atomically with that.
            return

        # An earlier run committed this job's transcript but the media isn't ready
        # (only possible if something outside this handler changed it back).
        log.info("transcribe: job %s already wrote transcript %s", ctx.job.id, existing.id)
        async with ctx.pool.acquire() as conn, conn.transaction():
            await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
            ready = await media_worker.mark_ready(conn, media_id)
            if ready is not None:
                await publish_media(conn, ctx.storage, ready)

    return transcribe_handler


async def _transcribe_and_store(
    ctx: JobContext, media: media_worker.MediaRow, transcriber: Transcriber
) -> None:
    assert media.duration_ms is not None
    with tempfile.TemporaryDirectory(prefix="cutline-transcribe-") as tmp:
        workdir = Path(tmp)
        src = workdir / "source"
        await ctx.storage.download_to_file(media.storage_key, src)
        result = await transcribe_file(
            src,
            duration_ms=media.duration_ms,
            transcriber=transcriber,
            workdir=workdir,
            on_progress=_report_progress(ctx, media.id),
        )
    if result.report.changed():
        log.info("transcribe: media %s word repairs: %s", media.id, result.report)
    validate_words(result.words, media.duration_ms)  # a bug here must not reach the db

    async with ctx.pool.acquire() as conn, conn.transaction():
        await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
        locked = await media_worker.get_media(conn, media.id, for_update=True)
        if locked is None or locked.state != "transcribing":
            log.info("transcribe: media %s changed state while transcribing; not writing", media.id)
            return
        row, created = await transcripts.insert_with_words(
            conn,
            media_id=media.id,
            job_id=ctx.job.id,
            model=transcriber.model_name,
            language=result.language,
            words=result.words,
        )
        # Ready in the same transaction as the words: either both commit or neither (C10).
        ready = await media_worker.mark_ready(conn, media.id)
        if ready is not None:
            await publish_media(conn, ctx.storage, ready)
    # The words are committed: only now is the job's progress complete.
    try:
        async with ctx.pool.acquire() as conn:
            await queue.set_progress(conn, ctx.job.id, worker_id=ctx.worker_id, progress=1.0)
    except Exception as exc:  # cosmetic; the job completes either way
        log.warning("transcribe: could not record final progress for job %s: %s", ctx.job.id, exc)
    log.info(
        "transcribe: media %s -> transcript %s v%d, %d words in %d chunks%s",
        media.id,
        row.id,
        row.version,
        len(result.words),
        len(result.chunks),
        "" if created else " (already existed)",
    )


transcribe_handler: Handler = make_transcribe_handler()


async def on_transcribe_dead(conn: Conn, job: Job) -> None:
    """queue on_dead hook: a dead transcribe job fails media still "transcribing" (C10 liveness)."""
    await fail_media_of_dead_job(conn, job, ("transcribing",), FAILED_MESSAGE)
