"""Job handler registry. Owned by Track C (probe, transcribe, peaks); Track H adds export.

The runner (Track B) looks up `HANDLERS[job.kind]` and calls it with a JobContext.
A kind with no handler fails permanently.

`on_dead` is the queue's dead-letter hook (see cutline_core.queue.OnDead): when a
probe or transcribe job goes to "dead", by fail() or by claim()'s sweep of a lease
that expired on the final attempt, it marks the media failed in the same transaction
and publishes a MediaEvent. A dead peaks job never fails the media: the transcript
is still usable without a waveform. `fail_stuck_media` is the periodic backstop for
anything the hook missed (a hook error, or media whose job is missing).
"""

from __future__ import annotations

import logging

import asyncpg

from cutline_core.db import Conn
from cutline_core.models.jobs import Job, JobKind
from cutline_core.queries import media_worker
from cutline_core.queue import Handler, OnDead
from cutline_worker.peaks import peaks_handler
from cutline_worker.probe import PROBE_FAILED_MESSAGE, on_probe_dead, probe_handler, publish_failed
from cutline_worker.transcribe import FAILED_MESSAGE, on_transcribe_dead, transcribe_handler

log = logging.getLogger(__name__)

HANDLERS: dict[JobKind, Handler] = {
    "probe": probe_handler,
    "peaks": peaks_handler,
    "transcribe": transcribe_handler,
}

DEAD_HOOKS: dict[JobKind, OnDead] = {
    "probe": on_probe_dead,
    "transcribe": on_transcribe_dead,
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
