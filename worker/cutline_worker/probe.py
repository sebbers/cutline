"""ffprobe checks on uploaded media (C7). Owned by Track C (worker media).

Also holds the small helpers the three media handlers share (payload parsing and
publishing a MediaEvent).

State machine for one media row (all transitions are conditional updates):

    uploaded --probe--> probing --probe ok--> transcribing --transcribe--> ready
        \\                  \\--C7 check fails--> failed
         peaks sets peaks_key whenever it finishes; it never changes the state.

Normalization (docs/timeline.md, "Clock"): an mp4/mov whose container doesn't start at
0 is remuxed (stream copy) before anything is measured, and the result overwrites the
upload under the same storage key, so every later reader sees a file that starts at 0.

Fencing: every transaction that writes a handler's result starts with
`queue.assert_held`, which locks the job row (so it can't be reclaimed until the
commit) and raises LeaseLostError if another worker owns the job now. The lock order
is therefore always job row, then media row, the same as queue.fail/claim calling the
on_dead hook. These transactions only do database work: no storage or ffmpeg calls.
"""

from __future__ import annotations

import asyncio
import logging
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any
from uuid import UUID

from cutline_core import queue
from cutline_core.db import Conn
from cutline_core.media import MediaCheckError, check_size, normalize_container, probe_and_check
from cutline_core.models.events import MediaEvent, ServerEvent
from cutline_core.models.jobs import Job
from cutline_core.models.media import MediaState
from cutline_core.queries import media_worker
from cutline_core.queries.media_worker import MediaRow
from cutline_core.queue import JobContext, PermanentJobError
from cutline_core.storage import Storage

log = logging.getLogger(__name__)

PROBE_FAILED_MESSAGE = "We couldn't process this upload. Please try again."


async def file_size(path: Path) -> int:
    stat = await asyncio.to_thread(path.stat)
    return stat.st_size


def media_id_from_payload(payload: Mapping[str, Any]) -> UUID:
    """Every media job's payload is {"media_id": "<uuid>"}."""
    raw = payload.get("media_id")
    try:
        return UUID(str(raw))
    except ValueError:
        raise PermanentJobError(f"job payload has no valid media_id: {raw!r}") from None


async def publish_media(conn: Conn, storage: Storage, media: MediaRow) -> None:
    """Publish a MediaEvent for `media` to its owner (delivered when `conn` commits)."""
    playback_url = await storage.presign_get(media.storage_key) if media.state != "failed" else None
    peaks_url = await storage.presign_get(media.peaks_key) if media.peaks_key else None
    event = MediaEvent(type="media", media=media.to_model(playback_url=playback_url, peaks_url=peaks_url))
    await queue.publish_event(conn, media.owner_id, ServerEvent(event))


async def fail_media(conn: Conn, storage: Storage, media_id: UUID, message: str) -> None:
    """Mark the media failed with a user-safe message and publish the change."""
    failed = await media_worker.mark_failed(conn, media_id, message)
    if failed is not None:
        await publish_media(conn, storage, failed)


async def publish_failed(conn: Conn, media: MediaRow) -> None:
    """A MediaEvent without URLs, for the hooks and backstops (they have no storage)."""
    event = MediaEvent(type="media", media=media.to_model(playback_url=None, peaks_url=None))
    await queue.publish_event(conn, media.owner_id, ServerEvent(event))


async def fail_media_of_dead_job(conn: Conn, job: Job, states: Sequence[MediaState], message: str) -> None:
    """The shared body of the on_dead hooks: fail the job's media if it is still in `states`."""
    media_id = await media_worker.media_id_of_job(conn, job.id)
    if media_id is None:
        return
    failed = await media_worker.fail_if_in(conn, media_id, states, message)
    if failed is not None:
        log.warning("%s job %s is dead; media %s marked failed", job.kind, job.id, media_id)
        await publish_failed(conn, failed)


async def on_probe_dead(conn: Conn, job: Job) -> None:
    """queue on_dead hook: a dead probe job fails media that hasn't got past probing.

    Media already "transcribing" or "ready" is left alone: an earlier run of this job
    finished probing, so the job dying afterwards doesn't affect the media.
    """
    await fail_media_of_dead_job(conn, job, ("uploaded", "probing"), PROBE_FAILED_MESSAGE)


async def _enqueue_followups(conn: Conn, media: MediaRow) -> None:
    payload = {"media_id": str(media.id)}
    await queue.enqueue(
        conn,
        kind="transcribe",
        payload=payload,
        project_id=media.project_id,
        dedupe_key=f"transcribe:{media.id}",
    )
    await queue.enqueue(
        conn, kind="peaks", payload=payload, project_id=media.project_id, dedupe_key=f"peaks:{media.id}"
    )


async def probe_handler(ctx: JobContext) -> None:
    """Probe the upload, enforce C7, then queue transcribe and peaks. Safe to repeat."""
    media_id = media_id_from_payload(ctx.job.payload)

    async with ctx.pool.acquire() as conn, conn.transaction():
        await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
        media = await media_worker.get_media(conn, media_id, for_update=True)
        if media is None:
            raise PermanentJobError(f"media {media_id} does not exist")
        if media.state == "uploaded":
            started = await media_worker.start_probing(conn, media_id)
            assert started is not None
            await publish_media(conn, ctx.storage, started)
        elif media.state in ("transcribing", "ready"):
            # An earlier run finished probing but died before completing the job.
            # Enqueueing again is a no-op thanks to the dedupe keys.
            await _enqueue_followups(conn, media)
            return
        elif media.state == "failed":
            log.info("probe: media %s already failed; nothing to do", media_id)
            return
        elif media.state != "probing":  # "uploading": the upload hasn't completed
            raise RuntimeError(f"media {media_id} is {media.state!r}, not uploaded yet")

    try:
        info = await ctx.storage.head(media.storage_key)
        if info is None:
            raise MediaCheckError("not_media", "The uploaded file is missing. Please upload it again.")
        check_size(info.size_bytes, ctx.settings)  # before downloading anything
        with tempfile.TemporaryDirectory(prefix="cutline-probe-") as tmp:
            path = Path(tmp) / "source"
            await ctx.storage.download_to_file(media.storage_key, path)
            normalized = await normalize_container(path, Path(tmp), ctx.settings)
            if normalized is not None:
                # The same key, overwritten: every later reader (transcribe, peaks, the
                # player, the export) gets the normalized file, and a rerun finds nothing
                # to do. The original bytes are not kept.
                await ctx.storage.upload_file(normalized, media.storage_key, content_type=media.mime)
                log.info("probe: media %s remuxed so its container starts at 0", media_id)
                path = normalized
            result = await probe_and_check(path, ctx.settings)
    except MediaCheckError as exc:
        log.info("probe: media %s rejected: %s", media_id, exc.code)
        async with ctx.pool.acquire() as conn, conn.transaction():
            await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
            await fail_media(conn, ctx.storage, media_id, exc.message)
        raise PermanentJobError(exc.message) from exc
    # Any other error (storage, ffprobe) propagates: the runner retries it, and when the
    # job dies on its last attempt `on_probe_dead` fails the media in the same transaction.

    async with ctx.pool.acquire() as conn, conn.transaction():
        await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
        done = await media_worker.finish_probe(conn, media_id, result)
        if done is None:
            log.info("probe: media %s left 'probing' while we worked; not advancing it", media_id)
            return
        await _enqueue_followups(conn, done)
        await publish_media(conn, ctx.storage, done)
    log.info(
        "probe: media %s ok: %s, %d ms, audio %s Hz from %d ms, video %s",
        media_id,
        result.format_name,
        result.duration_ms,
        result.sample_rate,
        result.audio_offset_ms,
        f"{result.width}x{result.height}" if result.has_video else "no",
    )
