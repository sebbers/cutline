"""Postgres job queue: SKIP LOCKED claims, leases, heartbeats, retries, dead letter.

The signatures and types here are the contract shared by Track A (enqueues jobs),
Track B (implements every function body, plus the worker runner) and Track C
(writes the job handlers). Track B owns this file and may add private helpers, but
it must not change a public signature without updating every caller.

Every function takes a connection, so callers can run it inside their own
transaction. For example, the api marks media "uploaded" and enqueues the probe job
in one transaction.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID

import asyncpg

from cutline_core.models.events import ServerEvent
from cutline_core.models.jobs import JobKind
from cutline_core.settings import Settings

if TYPE_CHECKING:
    from cutline_core.storage import Storage

# Postgres NOTIFY channel for live progress. The payload is JSON:
# {"user_id": "<uuid>", "event": <ServerEvent JSON>}. NOTIFY payloads must stay under
# 8000 bytes, so events carry ids and states, never transcripts.
EVENTS_CHANNEL = "cutline_events"

DEFAULT_LEASE_SECONDS = 60


class PermanentJobError(Exception):
    """A handler raises this when retrying can't help (e.g. the file isn't media).

    The job goes straight to "dead", and the handler is responsible for marking the
    affected media or export "failed" first.
    """


@dataclass(frozen=True, slots=True)
class ClaimedJob:
    id: UUID
    kind: JobKind
    payload: Mapping[str, Any]
    attempts: int  # including this attempt
    max_attempts: int
    project_id: UUID | None


@dataclass(frozen=True, slots=True)
class JobContext:
    """What the runner hands a job handler.

    Handlers must be idempotent (C2). A job can run again after a crash or an
    expired lease, so a handler's writes must be safe to repeat: key them on the
    job id or use upserts. Handlers must never mark anything "ready" before its data
    is fully written (C10).
    """

    job: ClaimedJob
    pool: asyncpg.Pool
    storage: Storage
    settings: Settings
    worker_id: str


Handler = Callable[[JobContext], Awaitable[None]]


async def enqueue(
    conn: asyncpg.Connection,
    *,
    kind: JobKind,
    payload: Mapping[str, Any],
    project_id: UUID | None = None,
    dedupe_key: str | None = None,
    run_after: datetime | None = None,
    max_attempts: int = 5,
) -> UUID:
    """Insert a queued job and return its id.

    If a job with the same dedupe_key exists, return that job's id and insert
    nothing (C2).
    """
    raise NotImplementedError


async def claim(
    conn: asyncpg.Connection,
    *,
    worker_id: str,
    kinds: Sequence[JobKind],
    lease_seconds: int = DEFAULT_LEASE_SECONDS,
) -> ClaimedJob | None:
    """Claim one runnable job, or return None.

    A job is runnable if it is queued with run_after <= now(), or if it is running
    with an expired lease. Claiming increments attempts and sets the lease. If that
    reaches max_attempts with the lease expired, the job goes to "dead" instead of
    being claimed.
    """
    raise NotImplementedError


async def heartbeat(
    conn: asyncpg.Connection,
    job_id: UUID,
    *,
    worker_id: str,
    lease_seconds: int = DEFAULT_LEASE_SECONDS,
) -> bool:
    """Extend the lease. Returns False if this worker no longer holds the job."""
    raise NotImplementedError


async def complete(conn: asyncpg.Connection, job_id: UUID, *, worker_id: str) -> bool:
    """Mark the job succeeded. Returns False if this worker no longer holds it."""
    raise NotImplementedError


async def fail(
    conn: asyncpg.Connection,
    job_id: UUID,
    *,
    worker_id: str,
    error: str,
    permanent: bool = False,
) -> None:
    """Record a failed attempt.

    The job is retried with backoff, or goes to "dead" if it is permanent or has
    used all of its attempts.
    """
    raise NotImplementedError


async def publish_event(conn: asyncpg.Connection, user_id: UUID, event: ServerEvent) -> None:
    """Send `event` to `user_id`'s open SSE streams with NOTIFY on EVENTS_CHANNEL.

    Inside a transaction, the notification is only delivered on commit.
    """
    raise NotImplementedError
