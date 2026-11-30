"""Job handler registry. Owned by Track C (probe, transcribe, peaks); Track H adds export.

The runner (Track B) looks up `HANDLERS[job.kind]` and calls it with a JobContext.
A kind with no handler fails permanently.

`on_dead` is the queue's dead-letter hook (see cutline_core.queue.OnDead): when a
probe or transcribe job goes to "dead", by fail() or by claim()'s sweep of a lease
that expired on the final attempt, it marks the media failed in the same transaction
and publishes a MediaEvent. A dead peaks job never fails the media: the transcript
is still usable without a waveform. A dead export job fails its export (Track H).
`media_upkeep` is the periodic backstop: it fails media the hook missed (a hook error,
or media whose job is missing), reverts upload completion claims whose api request died
(completing -> uploading), and fails exports whose job is dead or missing.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable

import asyncpg

from cutline_core.db import Conn
from cutline_core.models.jobs import Job, JobKind
from cutline_core.queries import exports_worker, media_worker
from cutline_core.queue import Handler, OnDead
from cutline_core.settings import Settings
from cutline_worker.export import FAILED_MESSAGE as EXPORT_FAILED_MESSAGE
from cutline_worker.export import export_handler, on_export_dead, publish_export
from cutline_worker.peaks import peaks_handler
from cutline_worker.probe import PROBE_FAILED_MESSAGE, on_probe_dead, probe_handler, publish_failed
from cutline_worker.transcribe import FAILED_MESSAGE, on_transcribe_dead, transcribe_handler

log = logging.getLogger(__name__)

HANDLERS: dict[JobKind, Handler] = {
    "probe": probe_handler,
    "peaks": peaks_handler,
    "transcribe": transcribe_handler,
    "export": export_handler,
}

DEAD_HOOKS: dict[JobKind, OnDead] = {
    "probe": on_probe_dead,
    "transcribe": on_transcribe_dead,
    "export": on_export_dead,
}


async def on_dead(conn: Conn, job: Job) -> None:
    """Dispatch to the kind's dead-letter hook. Kinds without one (peaks) do nothing."""
    hook = DEAD_HOOKS.get(job.kind)
    if hook is not None:
        await hook(conn, job)


_STUCK_BATCH = 100


async def fail_stuck_media(pool: asyncpg.Pool) -> int:
    """Fail media stuck in uploaded/probing/transcribing whose job is dead or missing.

    One short transaction per batch; returns how many media rows were failed.
    """
    errors = {"probe": PROBE_FAILED_MESSAGE, "transcribe": FAILED_MESSAGE}
    total = 0
    while True:
        async with pool.acquire() as conn, conn.transaction():
            failed = await media_worker.fail_stuck(conn, errors, limit=_STUCK_BATCH)
            for media in failed:
                await publish_failed(conn, media)
        total += len(failed)
        for media in failed:
            log.warning("backstop: media %s was stuck with no live job; marked failed", media.id)
        if len(failed) < _STUCK_BATCH:
            return total


async def revert_stale_completions(pool: asyncpg.Pool, *, ttl_s: int) -> int:
    """Backstop for a dead upload-complete request: completing -> uploading after the claim TTL.

    Publishes a MediaEvent per row, so an open project page offers Start over.
    """
    total = 0
    while True:
        async with pool.acquire() as conn, conn.transaction():
            reverted = await media_worker.revert_stale_claims(conn, ttl_s=ttl_s, limit=_STUCK_BATCH)
            for media in reverted:
                await publish_failed(conn, media)  # no URLs: the same small event shape
        total += len(reverted)
        for media in reverted:
            log.warning("backstop: media %s had a stale completion claim; back to uploading", media.id)
        if len(reverted) < _STUCK_BATCH:
            return total


async def fail_stuck_exports(pool: asyncpg.Pool) -> int:
    """Fail exports stuck in queued/rendering whose job is dead or missing (Track H)."""
    total = 0
    while True:
        async with pool.acquire() as conn, conn.transaction():
            failed = await exports_worker.fail_stuck(conn, EXPORT_FAILED_MESSAGE, limit=_STUCK_BATCH)
            for export in failed:
                await publish_export(conn, export)
        total += len(failed)
        for export in failed:
            log.warning("backstop: export %s was stuck with no live job; marked failed", export.id)
        if len(failed) < _STUCK_BATCH:
            return total


def media_upkeep(settings: Settings) -> Callable[[asyncpg.Pool], Awaitable[int]]:
    """The worker's periodic backstop: revert stale completion claims, fail stuck media and exports."""

    async def upkeep(pool: asyncpg.Pool) -> int:
        reverted = await revert_stale_completions(pool, ttl_s=settings.upload_complete_claim_ttl_s)
        return reverted + await fail_stuck_media(pool) + await fail_stuck_exports(pool)

    return upkeep
