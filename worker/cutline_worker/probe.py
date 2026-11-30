"""ffprobe checks on uploaded media (C7). Owned by Track C (worker media).

Also holds the small helpers the three media handlers share (payload parsing and
publishing a MediaEvent).

State machine for one media row (all transitions are conditional updates):

    uploaded --probe--> probing --probe ok--> transcribing --transcribe--> ready
        \\                  \\--C7 check fails--> failed
         peaks sets peaks_key whenever it finishes; it never changes the state.
"""

from __future__ import annotations

import asyncio
import logging
import tempfile
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, cast
from uuid import UUID

import asyncpg

from cutline_core import queue
from cutline_core.media import MediaCheckError, check_size, probe_and_check
from cutline_core.models.events import MediaEvent, ServerEvent
from cutline_core.queries import media_worker
from cutline_core.queries.media_worker import MediaRow
from cutline_core.queue import JobContext, PermanentJobError
from cutline_core.storage import Storage

log = logging.getLogger(__name__)

PROBE_FAILED_MESSAGE = "We couldn't process this upload. Please try again."


@asynccontextmanager
async def connect(pool: asyncpg.Pool, *, transaction: bool = False) -> AsyncIterator[asyncpg.Connection]:
    """A pooled connection (optionally inside a transaction), typed as a Connection.

    asyncpg hands out a PoolConnectionProxy, which forwards everything to the
    connection; the queue and query functions are typed against Connection.
    """
    async with pool.acquire() as proxy:
        conn = cast(asyncpg.Connection, proxy)
        if transaction:
            async with conn.transaction():
                yield conn
        else:
            yield conn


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


async def publish_media(conn: asyncpg.Connection, storage: Storage, media: MediaRow) -> None:
    """Publish a MediaEvent for `media` to its owner (delivered when `conn` commits)."""
    playback_url = await storage.presign_get(media.storage_key) if media.state != "failed" else None
    peaks_url = await storage.presign_get(media.peaks_key) if media.peaks_key else None
    event = MediaEvent(type="media", media=media.to_model(playback_url=playback_url, peaks_url=peaks_url))
    await queue.publish_event(conn, media.owner_id, ServerEvent(event))


async def fail_media(conn: asyncpg.Connection, storage: Storage, media_id: UUID, message: str) -> None:
    """Mark the media failed with a user-safe message and publish the change."""
    failed = await media_worker.mark_failed(conn, media_id, message)
    if failed is not None:
        await publish_media(conn, storage, failed)


async def _enqueue_followups(conn: asyncpg.Connection, media: MediaRow) -> None:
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

    async with connect(ctx.pool, transaction=True) as conn:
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
            result = await probe_and_check(path, ctx.settings)
    except MediaCheckError as exc:
        log.info("probe: media %s rejected: %s", media_id, exc.code)
        async with connect(ctx.pool, transaction=True) as conn:
            await fail_media(conn, ctx.storage, media_id, exc.message)
        raise PermanentJobError(exc.message) from exc
    except Exception:
        # Storage or ffprobe trouble: retryable, unless this was the last attempt.
        if ctx.job.attempts >= ctx.job.max_attempts:
            log.exception("probe: media %s failed on its last attempt", media_id)
            async with connect(ctx.pool, transaction=True) as conn:
                await fail_media(conn, ctx.storage, media_id, PROBE_FAILED_MESSAGE)
        raise

    async with connect(ctx.pool, transaction=True) as conn:
        done = await media_worker.finish_probe(conn, media_id, result)
        if done is None:
            log.info("probe: media %s left 'probing' while we worked; not advancing it", media_id)
            return
        await _enqueue_followups(conn, done)
        await publish_media(conn, ctx.storage, done)
    log.info(
        "probe: media %s ok: %s, %d ms, audio %s Hz, video %s",
        media_id,
        result.format_name,
        result.duration_ms,
        result.sample_rate,
        f"{result.width}x{result.height}" if result.has_video else "no",
    )
