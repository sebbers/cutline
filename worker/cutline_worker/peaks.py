"""Waveform peaks (min/max per 10 ms bucket). Owned by Track C (worker media).

The file format is documented in docs/peaks-format.md. The decode is streamed:
ffmpeg writes mono 16-bit PCM to a pipe and we reduce it one block at a time, so a
60-minute file never sits in memory (the peaks themselves are about 1.4 MB per hour).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import struct
import tempfile
from pathlib import Path
from uuid import UUID

import numpy as np
import numpy.typing as npt

from cutline_core import queue
from cutline_core.media import (
    FFMPEG,
    MediaCheckError,
    audio_decode_args,
    check_decoded_length,
    decode_limit_args,
    ffmpeg_input_args,
)
from cutline_core.queries import media_worker
from cutline_core.queue import JobContext, PermanentJobError
from cutline_worker.probe import fail_media, media_id_from_payload, publish_media

log = logging.getLogger(__name__)

MAGIC = b"CLPK"
VERSION = 1
FORMAT_INT16 = 1
BUCKET_MS = 10
DECODE_RATE = 16000
SAMPLES_PER_BUCKET = DECODE_RATE * BUCKET_MS // 1000  # 160
BUCKET_BYTES = SAMPLES_PER_BUCKET * 2
# magic, version, sample format, bucket_ms, bucket count, decoded length in ms
HEADER = struct.Struct("<4sBBHII")
HEADER_SIZE = HEADER.size  # 16
CONTENT_TYPE = "application/octet-stream"

READ_BYTES = BUCKET_BYTES * 100  # 1 s of audio per read
READ_STALL_TIMEOUT_S = 60.0  # ffmpeg producing nothing for this long is killed
DECODE_TIMEOUT_S = 30 * 60.0  # and so is a decode running longer than this


def peaks_key(media_id: UUID) -> str:
    """Server-generated and deterministic, so a rerun overwrites the same object."""
    return f"peaks/{media_id}/v{VERSION}.bin"


class PeaksError(RuntimeError):
    pass


class PeaksAccumulator:
    """Reduces a stream of little-endian s16 mono samples to (min, max) per bucket."""

    def __init__(self) -> None:
        self._parts: list[bytes] = []
        self._carry = b""
        self.samples = 0
        self.count = 0

    def _add(self, samples: npt.NDArray[np.int16]) -> None:
        block = samples.reshape(-1, SAMPLES_PER_BUCKET)
        pairs = np.empty((block.shape[0], 2), dtype="<i2")
        pairs[:, 0] = block.min(axis=1)
        pairs[:, 1] = block.max(axis=1)
        self._parts.append(pairs.tobytes())
        self.count += block.shape[0]
        self.samples += samples.size

    def feed(self, data: bytes) -> None:
        buf = self._carry + data if self._carry else data
        whole = len(buf) - len(buf) % BUCKET_BYTES
        self._carry = buf[whole:]
        if whole:
            self._add(np.frombuffer(buf[:whole], dtype="<i2"))

    def finish(self) -> bytes:
        tail = self._carry[: len(self._carry) - len(self._carry) % 2]
        self._carry = b""
        if tail:
            # The last, partial bucket: min/max over the samples it has.
            samples = np.frombuffer(tail, dtype="<i2")
            self._parts.append(np.array([samples.min(), samples.max()], dtype="<i2").tobytes())
            self.count += 1
            self.samples += samples.size
        decoded_ms = self.samples * 1000 // DECODE_RATE
        header = HEADER.pack(MAGIC, VERSION, FORMAT_INT16, BUCKET_MS, self.count, decoded_ms)
        return header + b"".join(self._parts)


def parse_peaks(data: bytes) -> tuple[int, int, int, npt.NDArray[np.int16]]:
    """Read a peaks file: (bucket_ms, count, decoded_ms, int16 array of shape (count, 2)).

    The same steps the browser takes with a DataView; used by the tests.
    """
    magic, version, fmt, bucket_ms, count, decoded_ms = HEADER.unpack_from(data, 0)
    if magic != MAGIC or version != VERSION or fmt != FORMAT_INT16:
        raise ValueError("not a version 1 int16 peaks file")
    body = np.frombuffer(data, dtype="<i2", offset=HEADER_SIZE)
    if body.size != count * 2:
        raise ValueError("peaks body length does not match the header count")
    return int(bucket_ms), int(count), int(decoded_ms), body.reshape(count, 2)


async def compute_peaks(
    path: Path, *, duration_ms: int | None = None, timeout_s: float = DECODE_TIMEOUT_S
) -> bytes:
    """Decode the first audio stream of `path` to mono 16 kHz PCM and return the peaks file.

    Bucket 0 starts at container time 0 (`audio_decode_args`; docs/timeline.md, "Clock"):
    audio that starts late is preceded by silent buckets.

    With `duration_ms` (the probed duration) the decode stops just after it, and a
    file whose audio runs well past it raises MediaCheckError("duration_mismatch").
    """
    args = [
        FFMPEG,
        "-nostdin",
        "-v",
        "error",
        *ffmpeg_input_args(path),
        *audio_decode_args(DECODE_RATE),
        *(decode_limit_args(duration_ms) if duration_ms is not None else []),
        "pipe:1",
    ]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert proc.stdout is not None and proc.stderr is not None
    stdout = proc.stdout
    stderr_task = asyncio.create_task(proc.stderr.read())
    acc = PeaksAccumulator()
    try:
        async with asyncio.timeout(timeout_s):
            while chunk := await asyncio.wait_for(stdout.read(READ_BYTES), READ_STALL_TIMEOUT_S):
                acc.feed(chunk)
            code = await proc.wait()
            stderr = await stderr_task
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        stderr_task.cancel()
        raise
    if code != 0:
        raise PeaksError(f"ffmpeg decode failed ({code}): {stderr.decode(errors='replace')[-500:]}")
    data = acc.finish()
    if duration_ms is not None:
        check_decoded_length(acc.samples * 1000 // DECODE_RATE, duration_ms)
    return data


async def peaks_handler(ctx: JobContext) -> None:
    """Compute the peaks file, upload it and set media.peaks_key. Safe to repeat.

    It never changes the media state: the media can be "ready" before its peaks
    exist, and peaks_url appears in a later MediaEvent (see docs/peaks-format.md).
    """
    media_id = media_id_from_payload(ctx.job.payload)
    async with ctx.pool.acquire() as conn:
        media = await media_worker.get_media(conn, media_id)
    if media is None or media.state == "failed":
        log.info("peaks: media %s is gone or failed; nothing to do", media_id)
        return
    if media.duration_ms is None:
        raise RuntimeError(f"media {media_id} has not been probed yet")

    with tempfile.TemporaryDirectory(prefix="cutline-peaks-") as tmp:
        src = Path(tmp) / "source"
        await ctx.storage.download_to_file(media.storage_key, src)
        try:
            data = await compute_peaks(src, duration_ms=media.duration_ms)
        except MediaCheckError as exc:
            async with ctx.pool.acquire() as conn, conn.transaction():
                await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
                await fail_media(conn, ctx.storage, media_id, exc.message)
            raise PermanentJobError(exc.message) from exc

    key = peaks_key(media_id)
    await ctx.storage.put_bytes(key, data, content_type=CONTENT_TYPE)
    async with ctx.pool.acquire() as conn, conn.transaction():
        await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
        updated = await media_worker.set_peaks_key(conn, media_id, key)
        if updated is not None:
            await publish_media(conn, ctx.storage, updated)
    log.info("peaks: media %s, %d buckets", media_id, (len(data) - HEADER_SIZE) // 4)
