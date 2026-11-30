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

import json
import logging
import random
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID

import asyncpg

from cutline_core.db import Conn as Conn  # re-exported: queue.Conn
from cutline_core.db import Executor
from cutline_core.models.events import JobEvent, ServerEvent
from cutline_core.models.jobs import Job, JobKind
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

    Fencing: the runner cancels a handler before its lease can run out, but a
    handler that commits its result should still call
    `assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)` inside that final
    transaction, before marking anything ready. It locks the job row, so the job
    can't be reclaimed while the transaction commits, and raises LeaseLostError
    (rolling the transaction back) if another worker already owns the job.

    Handlers must not block the event loop (run CPU-bound work such as Whisper in
    a thread or process) and must not swallow asyncio.CancelledError: cancellation
    is how a lost lease and shutdown stop them.
    """

    job: ClaimedJob
    pool: asyncpg.Pool
    storage: Storage
    settings: Settings
    worker_id: str


Handler = Callable[[JobContext], Awaitable[None]]

# Called when a job goes to "dead", inside the transaction that dead-letters it (both
# fail() and claim()'s sweep of jobs whose lease expired on the final attempt), so the
# job's owner can fail what the job was making (e.g. the media) atomically with it.
# It runs in a savepoint: if it raises, its writes are rolled back and logged, and the
# job is still dead-lettered (a periodic backstop in the worker catches what it missed).
OnDead = Callable[[Conn, Job], Awaitable[None]]

# Every function here takes `Conn` (cutline_core.db.Conn): a plain connection or one
# acquired from a pool, so callers never cast. It is re-exported as queue.Conn.


# NOTIFY channel the worker LISTENs on to wake up early. enqueue() sends the job kind
# as the payload; it is only a hint, since workers also poll (see worker runner).
JOBS_CHANNEL = "cutline_jobs"

# Postgres rejects NOTIFY payloads of 8000 bytes or more.
MAX_EVENT_PAYLOAD_BYTES = 7999


class EventTooLargeError(ValueError):
    """publish_event was given an event whose NOTIFY payload would be 8000 bytes or more."""


class LeaseLostError(Exception):
    """This worker no longer holds the job (its lease expired and it was reclaimed)."""


log = logging.getLogger("cutline.queue")

# Retry backoff: attempt n waits min(CAP, BASE * 2**(n-1)) seconds, scaled by a random
# factor in [0.5, 1.0] ("equal jitter") so failed jobs don't retry in lockstep.
_BACKOFF_BASE_SECONDS = 2.0
_BACKOFF_CAP_SECONDS = 300.0
# last_error is kept to this many characters; job events carry at most _EVENT_ERROR_CHARS
# of it so the NOTIFY payload stays small (GET /v1/jobs/{id} has the stored text).
_MAX_ERROR_CHARS = 2000
_EVENT_ERROR_CHARS = 500
_TRUNCATED = " [truncated]"
# How many exhausted, lease-expired jobs one claim() call moves to "dead".
_DEAD_LETTER_BATCH = 50

# Columns for building a models.Job, plus the owning user for job events.
_JOB_COLUMNS = """
    j.id, j.kind, j.state, j.attempts, j.max_attempts, j.project_id, j.last_error, j.progress,
    j.created_at, j.updated_at, j.finished_at,
    (SELECT p.owner_id FROM projects p WHERE p.id = j.project_id) AS owner_id
"""


def _backoff_seconds(attempts: int, jitter: float | None = None) -> float:
    """Delay before retrying a job that has failed `attempts` times (attempts >= 1)."""
    exp = _BACKOFF_BASE_SECONDS * 2.0 ** max(0, min(attempts - 1, 30))
    factor = random.uniform(0.5, 1.0) if jitter is None else 0.5 + 0.5 * jitter
    return min(_BACKOFF_CAP_SECONDS, exp) * factor


def _clean_error(error: str, limit: int = _MAX_ERROR_CHARS) -> str:
    """Make the text storable (valid UTF-8, no NUL) and truncate it to `limit` characters."""
    text = error.encode("utf-8", "replace").decode("utf-8").replace("\x00", "\N{REPLACEMENT CHARACTER}")
    if len(text) <= limit:
        return text
    return text[: limit - len(_TRUNCATED)] + _TRUNCATED


def _job_from_row(row: asyncpg.Record, *, event: bool = False) -> Job:
    last_error = row["last_error"]
    if event and last_error is not None:
        last_error = _clean_error(last_error, _EVENT_ERROR_CHARS)
    return Job(
        id=row["id"],
        kind=row["kind"],
        state=row["state"],
        attempts=row["attempts"],
        max_attempts=row["max_attempts"],
        project_id=row["project_id"],
        last_error=last_error,
        progress=row["progress"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        finished_at=row["finished_at"],
    )


def _encode_event(user_id: UUID, event: ServerEvent) -> str:
    payload = json.dumps(
        {"user_id": str(user_id), "event": event.model_dump(mode="json")},
        separators=(",", ":"),
        ensure_ascii=False,
    )
    size = len(payload.encode("utf-8"))
    if size > MAX_EVENT_PAYLOAD_BYTES:
        raise EventTooLargeError(
            f"event payload is {size} bytes; NOTIFY allows at most {MAX_EVENT_PAYLOAD_BYTES}. "
            "Events must carry ids and states, not bulk data."
        )
    return payload


async def _run_on_dead(conn: Conn, on_dead: OnDead | None, row: asyncpg.Record) -> None:
    if on_dead is None:
        return
    job = _job_from_row(row)
    try:
        async with conn.transaction():  # a savepoint inside the dead-letter transaction
            await on_dead(conn, job)
    except Exception:
        log.exception("on_dead hook failed for %s job %s; the job is dead-lettered anyway", job.kind, job.id)


async def _emit_job_event(conn: Conn, row: asyncpg.Record) -> None:
    """Tell the owner's SSE streams about a job state change (on commit)."""
    owner_id = row["owner_id"]
    if owner_id is None:
        return  # a job with no project has no owner to tell
    event = ServerEvent(JobEvent(type="job", job=_job_from_row(row, event=True)))
    await publish_event(conn, owner_id, event)


async def enqueue(
    conn: Conn,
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

    The existing id is returned even if its kind, payload or project differ from
    this call's: the dedupe key alone identifies the logical job.
    """
    body = json.dumps(dict(payload), separators=(",", ":"))
    # Statement-level ON CONFLICT waits for a concurrent inserter of the same key to
    # commit or roll back, so the SELECT that follows sees the winner's row. The loop
    # covers the rare case where the conflicting row vanished in between (the winner's
    # transaction was rolled back after our insert gave up, or the row was deleted).
    for _ in range(5):
        async with conn.transaction():
            row = await conn.fetchrow(
                f"""
                INSERT INTO jobs AS j (kind, payload, project_id, dedupe_key, run_after, max_attempts)
                VALUES ($1, $2::text::jsonb, $3, $4, coalesce($5, now()), $6)
                ON CONFLICT (dedupe_key) DO NOTHING
                RETURNING {_JOB_COLUMNS}
                """,
                kind,
                body,
                project_id,
                dedupe_key,
                run_after,
                max_attempts,
            )
            if row is not None:
                await conn.execute("SELECT pg_notify($1, $2)", JOBS_CHANNEL, kind)
                await _emit_job_event(conn, row)
                job_id: UUID = row["id"]
                return job_id
        existing: UUID | None = await conn.fetchval("SELECT id FROM jobs WHERE dedupe_key = $1", dedupe_key)
        if existing is not None:
            return existing
    raise RuntimeError(f"could not enqueue or find the job with dedupe_key {dedupe_key!r}")


# claim() probes these in order. Each is one index scan that stops at the first
# unlocked row (jobs_expired_lease_idx, then jobs_claim_idx), never a sort of the
# whole backlog. Reclaiming crashed work comes first; it is normally empty.
_CLAIM_PROBES = (
    "state = 'running' AND lease_until < now() ORDER BY lease_until",
    "state = 'queued' AND run_after <= now() ORDER BY run_after",
)


async def claim(
    conn: Conn,
    *,
    worker_id: str,
    kinds: Sequence[JobKind],
    lease_seconds: int = DEFAULT_LEASE_SECONDS,
    on_dead: OnDead | None = None,
) -> ClaimedJob | None:
    """Claim one runnable job, or return None.

    A job is runnable if it is queued with run_after <= now(), or if it is running
    with an expired lease. Claiming increments attempts and sets the lease. If that
    reaches max_attempts with the lease expired, the job goes to "dead" instead of
    being claimed, and `on_dead` is called for it in the same transaction. The sweep
    covers every kind, not just `kinds`, so `on_dead` must handle any kind.
    """
    if lease_seconds <= 0:
        raise ValueError("lease_seconds must be positive")
    if not kinds:
        return None
    async with conn.transaction():
        # A running job whose lease expired on its final attempt: its worker died (or
        # hung) on the last try, so it is dead-lettered rather than run again.
        dead = await conn.fetch(
            f"""
            WITH expired AS (
                SELECT id FROM jobs
                WHERE state = 'running' AND lease_until < now() AND attempts >= max_attempts
                ORDER BY lease_until
                LIMIT {_DEAD_LETTER_BATCH}
                FOR UPDATE SKIP LOCKED
            )
            UPDATE jobs AS j
            SET state = 'dead', finished_at = now(), lease_until = NULL,
                last_error = left(
                    coalesce(j.last_error || E'\\n', '')
                    || 'lease expired on the final attempt (the worker died or stalled)',
                    {_MAX_ERROR_CHARS})
            FROM expired
            WHERE j.id = expired.id
            RETURNING {_JOB_COLUMNS}
            """
        )
        for dead_row in dead:
            await _run_on_dead(conn, on_dead, dead_row)
            await _emit_job_event(conn, dead_row)

        row: asyncpg.Record | None = None
        for probe in _CLAIM_PROBES:
            where, order = probe.split(" ORDER BY ")
            row = await conn.fetchrow(
                f"""
                WITH candidate AS (
                    SELECT id FROM jobs
                    WHERE {where} AND kind = ANY($1::text[]) AND attempts < max_attempts
                    ORDER BY {order}
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED
                )
                UPDATE jobs AS j
                SET state = 'running',
                    attempts = j.attempts + 1,
                    locked_by = $2,
                    lease_until = now() + make_interval(secs => $3::float8),
                    heartbeat_at = now(),
                    finished_at = NULL,
                    progress = NULL
                FROM candidate
                WHERE j.id = candidate.id
                RETURNING {_JOB_COLUMNS}, j.payload::text AS payload_text
                """,
                list(kinds),
                worker_id,
                float(lease_seconds),
            )
            if row is not None:
                break
        if row is None:
            return None
        await _emit_job_event(conn, row)
    return ClaimedJob(
        id=row["id"],
        kind=row["kind"],
        payload=json.loads(row["payload_text"]),
        attempts=row["attempts"],
        max_attempts=row["max_attempts"],
        project_id=row["project_id"],
    )


async def heartbeat(
    conn: Conn,
    job_id: UUID,
    *,
    worker_id: str,
    lease_seconds: int = DEFAULT_LEASE_SECONDS,
) -> bool:
    """Extend the lease. Returns False if this worker no longer holds the job."""
    if lease_seconds <= 0:
        raise ValueError("lease_seconds must be positive")
    extended = await conn.fetchval(
        """
        UPDATE jobs
        SET lease_until = now() + make_interval(secs => $3::float8), heartbeat_at = now()
        WHERE id = $1 AND state = 'running' AND locked_by = $2
        RETURNING true
        """,
        job_id,
        worker_id,
        float(lease_seconds),
    )
    return extended is True


async def assert_held(conn: Conn, job_id: UUID, *, worker_id: str) -> None:
    """Raise LeaseLostError unless this worker holds the job; lock its row if it does.

    Call it inside the transaction that commits a handler's result. The row lock
    lasts until that transaction ends, so the job can't be reclaimed in between.
    (Outside a transaction the check still works, but the lock ends at once.)
    """
    held = await conn.fetchval(
        "SELECT true FROM jobs WHERE id = $1 AND state = 'running' AND locked_by = $2 FOR UPDATE",
        job_id,
        worker_id,
    )
    if held is not True:
        raise LeaseLostError(f"worker {worker_id} no longer holds job {job_id}")


# set_progress writes at most once per this many seconds per job (per process), plus
# always the final value 1.0, so a fast chunk loop can't flood NOTIFY or the jobs row.
PROGRESS_MIN_INTERVAL_S = 1.0
_progress_sent: dict[tuple[UUID, str], float] = {}


async def set_progress(conn: Conn, job_id: UUID, *, worker_id: str, progress: float) -> bool:
    """Record a running job's progress (clamped to 0..1) and publish a JobEvent.

    Fenced: raises LeaseLostError if this worker no longer holds the job. Throttled to
    about once a second per job; returns False when the update was skipped.
    """
    value = min(1.0, max(0.0, float(progress)))
    key = (job_id, worker_id)
    now = time.monotonic()
    last = _progress_sent.get(key)
    if value < 1.0 and last is not None and now - last < PROGRESS_MIN_INTERVAL_S:
        return False
    async with conn.transaction():
        row = await conn.fetchrow(
            f"""
            UPDATE jobs AS j SET progress = $3
            WHERE j.id = $1 AND j.state = 'running' AND j.locked_by = $2
            RETURNING {_JOB_COLUMNS}
            """,
            job_id,
            worker_id,
            value,
        )
        if row is None:
            _progress_sent.pop(key, None)
            raise LeaseLostError(f"worker {worker_id} no longer holds job {job_id}")
        await _emit_job_event(conn, row)
    if len(_progress_sent) > 10_000:  # one entry per running job; drop the stale ones
        for k in [k for k, t in _progress_sent.items() if now - t > 60]:
            del _progress_sent[k]
    _progress_sent[key] = now
    return True


async def complete(conn: Conn, job_id: UUID, *, worker_id: str) -> bool:
    """Mark the job succeeded. Returns False if this worker no longer holds it."""
    async with conn.transaction():
        row = await conn.fetchrow(
            f"""
            UPDATE jobs AS j
            SET state = 'succeeded', finished_at = now(), lease_until = NULL
            WHERE j.id = $1 AND j.state = 'running' AND j.locked_by = $2
            RETURNING {_JOB_COLUMNS}
            """,
            job_id,
            worker_id,
        )
        if row is None:
            return False
        await _emit_job_event(conn, row)
    return True


async def release(conn: Conn, job_id: UUID, *, worker_id: str) -> bool:
    """Hand a job back unfinished (worker shutdown): queued, due now, attempt not counted.

    Returns False if this worker no longer holds it. Not for a lost lease: then the
    job already belongs to someone else.
    """
    async with conn.transaction():
        row = await conn.fetchrow(
            f"""
            UPDATE jobs AS j
            SET state = 'queued', attempts = greatest(j.attempts - 1, 0), locked_by = NULL,
                lease_until = NULL, run_after = now()
            WHERE j.id = $1 AND j.state = 'running' AND j.locked_by = $2
            RETURNING {_JOB_COLUMNS}
            """,
            job_id,
            worker_id,
        )
        if row is None:
            return False
        await conn.execute("SELECT pg_notify($1, $2)", JOBS_CHANNEL, row["kind"])
        await _emit_job_event(conn, row)
    return True


async def fail(
    conn: Conn,
    job_id: UUID,
    *,
    worker_id: str,
    error: str,
    permanent: bool = False,
    on_dead: OnDead | None = None,
) -> None:
    """Record a failed attempt.

    The job is retried with backoff, or goes to "dead" if it is permanent or has
    used all of its attempts; then `on_dead` is called in the same transaction.
    """
    message = _clean_error(error)
    async with conn.transaction():
        current = await conn.fetchrow(
            """
            SELECT attempts, max_attempts FROM jobs
            WHERE id = $1 AND state = 'running' AND locked_by = $2
            FOR UPDATE
            """,
            job_id,
            worker_id,
        )
        if current is None:
            return  # the lease was lost; the job now belongs to someone else
        if permanent or current["attempts"] >= current["max_attempts"]:
            row = await conn.fetchrow(
                f"""
                UPDATE jobs AS j
                SET state = 'dead', finished_at = now(), lease_until = NULL, last_error = $2
                WHERE j.id = $1
                RETURNING {_JOB_COLUMNS}
                """,
                job_id,
                message,
            )
            assert row is not None
            await _run_on_dead(conn, on_dead, row)
        else:
            row = await conn.fetchrow(
                f"""
                UPDATE jobs AS j
                SET state = 'queued', lease_until = NULL, locked_by = NULL, last_error = $2,
                    progress = NULL, run_after = now() + make_interval(secs => $3::float8)
                WHERE j.id = $1
                RETURNING {_JOB_COLUMNS}
                """,
                job_id,
                message,
                _backoff_seconds(current["attempts"]),
            )
        assert row is not None  # the row is locked by this transaction
        await _emit_job_event(conn, row)


async def publish_event(conn: Conn, user_id: UUID, event: ServerEvent) -> None:
    """Send `event` to `user_id`'s open SSE streams with NOTIFY on EVENTS_CHANNEL.

    Inside a transaction, the notification is only delivered on commit.
    """
    await conn.execute("SELECT pg_notify($1, $2)", EVENTS_CHANNEL, _encode_event(user_id, event))


async def get_job_for_owner(conn: Executor, job_id: UUID, *, owner_id: UUID) -> Job | None:
    """The job if it belongs to a project owned by `owner_id`, else None (C8).

    A job with no project is owned by nobody and is never returned.
    """
    row = await conn.fetchrow(
        f"""
        SELECT {_JOB_COLUMNS}
        FROM jobs AS j
        JOIN projects AS p ON p.id = j.project_id
        WHERE j.id = $1 AND p.owner_id = $2
        """,
        job_id,
        owner_id,
    )
    return None if row is None else _job_from_row(row)
