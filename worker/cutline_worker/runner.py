"""Worker entry point and job loop. Owned by Track B (job queue).

`python -m cutline_worker` runs `serve()`: claim jobs from the Postgres queue, run
their handlers with a heartbeat, and record the outcome.

Lanes. Jobs run in lanes, each with its own kinds and its own concurrency, so cheap
jobs never queue behind expensive ones. By default the light lane runs probe and
peaks (2 at a time) and the heavy lane runs transcribe and export (1 at a time), so
the waveform's peaks job finishes while a long transcription is still running. Each
lane claims only its own kinds (the claim query filters by kind); the lanes share
the pool, the LISTEN connection, the heartbeats and the shutdown below. Configure
them with CUTLINE_WORKER_LIGHT_KINDS / _LIGHT_CONCURRENCY / _HEAVY_CONCURRENCY; every
handled kind that isn't light is heavy.

How it waits for work. One claimer loop claims a job whenever a lane has a free slot. When
there is nothing to claim it sleeps with exponential backoff (50 ms doubling to
`idle_poll_max_seconds`, 5 s by default), and a dedicated asyncpg connection LISTENs
on `JOBS_CHANNEL`, which `enqueue` notifies on commit, so a new job wakes the loop at
once. Polling stays as the safety net: it covers retries whose run_after has passed,
leases that expired on a dead worker, and any time the LISTEN connection is down
(it is re-opened opportunistically while idle). An idle worker costs one indexed
query every few seconds.

How a job runs. Each claim gets its own fencing id (`locked_by`), so a stale run can
never complete or fail a job that was reclaimed, even by this same process. While
the handler runs, a watchdog task heartbeats every lease/3; each heartbeat
(acquire, UPDATE, release) is bounded by one timeout so a network partition can't
hang it. The handler is cancelled, and its result discarded, as soon as a heartbeat
finds the job owned by someone else, or at the latest at
`send time of the last successful heartbeat + 0.75 x lease`: before the lease can
expire and another worker can reclaim the job. For the last word, handlers call
`queue.assert_held` inside their final commit transaction. A handler that raises
PermanentJobError dead-letters the job; any other exception is a retry with
backoff (see cutline_core.queue). Nothing a handler raises can crash the loop.

Shutdown. SIGTERM or SIGINT stops claiming at once. Running jobs get
`grace_seconds` (30 s by default) to finish; a second signal ends the grace period
early. Jobs still running after that are cancelled and released: put back to
"queued", due now, with the attempt not counted, so a deploy neither burns an
attempt nor delays the rerun by a whole lease. A handler that ignores cancellation
gets `_CANCEL_WAIT_SECONDS` more; then its job is released anyway and the process
exits without it (its open transaction rolls back when the connection drops).
Handlers must therefore not block the event loop and must not swallow
CancelledError. After a SIGKILL nothing is released: the lease expires and any
worker reclaims the job (that counts as an attempt), which is why handlers must be
idempotent (C2) and must not mark anything ready before it is fully written (C10).

Dead letters. When a job goes to "dead" (by fail() or by claim()'s sweep of a lease
that expired on the final attempt), the queue calls the worker's `on_dead` hook in
that same transaction; the media handlers use it to mark the media failed. A
`maintenance` task (every 5 minutes by default) is the backstop: it fails media stuck
in progress whose job is dead or missing.

Nothing here imports faster-whisper; transcription code loads it lazily.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import signal
import socket
import sys
import uuid
from collections import Counter
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass

import asyncpg
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from cutline_core.db import pool_context
from cutline_core.models.jobs import JobKind
from cutline_core.queries import health
from cutline_core.queue import (
    DEFAULT_LEASE_SECONDS,
    JOBS_CHANNEL,
    ClaimedJob,
    Handler,
    JobContext,
    LeaseLostError,
    OnDead,
    PermanentJobError,
    claim,
    complete,
    fail,
    heartbeat,
    release,
)
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import Storage

log = logging.getLogger("cutline_worker")

StorageFactory = Callable[[Settings], Storage]
# A periodic task the worker runs on its pool (e.g. the stuck-media backstop).
Maintenance = Callable[[asyncpg.Pool], Awaitable[object]]

_IDLE_POLL_MIN_SECONDS = 0.05
# The handler is cancelled this far into a lease that hasn't been renewed.
_LEASE_SAFETY_FRACTION = 0.75
# How long cancelled handlers get to unwind at shutdown before the worker gives up on them.
_CANCEL_WAIT_SECONDS = 5.0
_LISTEN_RETRY_SECONDS = 5.0


DEFAULT_LIGHT_KINDS: tuple[JobKind, ...] = ("probe", "peaks")


class WorkerSettings(BaseSettings):
    """Runner tuning from CUTLINE_WORKER_* environment variables."""

    model_config = SettingsConfigDict(env_prefix="CUTLINE_WORKER_", env_file=".env", extra="ignore")

    # The light lane: quick ffmpeg jobs that must not wait behind a transcription.
    # Env: CUTLINE_WORKER_LIGHT_KINDS='["probe","peaks"]' (JSON list).
    light_kinds: list[JobKind] = Field(default_factory=lambda: list(DEFAULT_LIGHT_KINDS))
    light_concurrency: int = Field(default=2, ge=1)
    # The heavy lane: every other kind. Whisper and the export render are CPU-bound, so
    # one at a time per process is the default.
    heavy_concurrency: int = Field(default=1, ge=1)
    lease_seconds: int = Field(default=DEFAULT_LEASE_SECONDS, ge=1)
    grace_seconds: float = Field(default=30.0, ge=0)
    idle_poll_max_seconds: float = Field(default=5.0, gt=0)
    cancel_wait_seconds: float = Field(default=_CANCEL_WAIT_SECONDS, ge=0)
    # How often the stuck-media backstop runs (cutline_worker.handlers.fail_stuck_media).
    maintenance_interval_seconds: float = Field(default=300.0, gt=0)


@dataclass(frozen=True)
class Lane:
    """A set of job kinds with its own concurrency limit."""

    name: str
    kinds: frozenset[JobKind]
    concurrency: int


def lanes_from_settings(ws: WorkerSettings, kinds: Sequence[JobKind]) -> list[Lane]:
    """Split the handled kinds into the light lane (ws.light_kinds) and the heavy lane (the rest).

    A lane with no handled kinds is left out, so a worker that only handles light
    kinds has one lane.
    """
    light = frozenset(k for k in kinds if k in ws.light_kinds)
    heavy = frozenset(k for k in kinds if k not in light)
    lanes = [Lane("light", light, ws.light_concurrency), Lane("heavy", heavy, ws.heavy_concurrency)]
    return [lane for lane in lanes if lane.kinds]


def s3_storage(settings: Settings) -> Storage:
    """The default storage factory: Track A's S3Storage, built from the settings.

    Building the client makes no network call, so the worker starts even when the
    bucket is unreachable. Storage is checked lazily: the first handler that needs it
    fails with the S3 error, which is an ordinary retryable job failure (backoff, then
    dead letter and the media marked failed through the on_dead hook). There is no
    startup preflight, so a bucket outage never stops the worker from draining jobs
    that don't need storage or from recording failures.
    """
    from cutline_core.storage_s3 import S3Storage  # boto3 loads only when the worker starts

    return S3Storage.from_settings(settings)


class Worker:
    """The claim / heartbeat / complete loop over one asyncpg pool."""

    def __init__(
        self,
        pool: asyncpg.Pool,
        *,
        settings: Settings,
        storage: Storage,
        handlers: Mapping[JobKind, Handler],
        dsn: str | None = None,
        concurrency: int = 1,
        lanes: Sequence[Lane] | None = None,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
        grace_seconds: float = 30.0,
        idle_poll_max_seconds: float = 5.0,
        idle_poll_min_seconds: float = _IDLE_POLL_MIN_SECONDS,
        cancel_wait_seconds: float = _CANCEL_WAIT_SECONDS,
        name: str | None = None,
        on_dead: OnDead | None = None,
        maintenance: Maintenance | None = None,
        maintenance_interval_seconds: float = 300.0,
    ) -> None:
        if concurrency < 1:
            raise ValueError("concurrency must be at least 1")
        self.pool = pool
        self.settings = settings
        self.storage = storage
        self.handlers = dict(handlers)
        self.dsn = dsn or settings.database_url
        # Without explicit lanes, one lane runs every handled kind `concurrency` at a time.
        self.lanes = (
            list(lanes) if lanes is not None else [Lane("all", frozenset(self.handlers), concurrency)]
        )
        _check_lanes(self.lanes, set(self.handlers))
        self.concurrency = sum(lane.concurrency for lane in self.lanes)
        self.lease_seconds = lease_seconds
        self.grace_seconds = grace_seconds
        self.idle_poll_max_seconds = idle_poll_max_seconds
        self.idle_poll_min_seconds = min(idle_poll_min_seconds, idle_poll_max_seconds)
        self.cancel_wait_seconds = cancel_wait_seconds
        # Passed to queue.claim and queue.fail: runs when a job is dead-lettered.
        self.on_dead = on_dead
        self.maintenance = maintenance
        self.maintenance_interval_seconds = maintenance_interval_seconds
        self.name = name or f"{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}"
        self._claims = 0
        self._tasks: dict[asyncio.Task[None], tuple[ClaimedJob, str]] = {}
        self._lane_running: Counter[str] = Counter()
        self.abandoned = 0  # handlers that ignored cancellation at shutdown
        self._wake = asyncio.Event()
        self._stopping = False
        self._force = asyncio.Event()
        self._listener: asyncpg.Connection | None = None
        self._listen_attempted_at = float("-inf")

    # --- control ---------------------------------------------------------------------

    def stop(self) -> None:
        """Stop claiming and let running jobs finish. Calling it again skips the grace period."""
        if self._stopping:
            log.warning("second stop request: cancelling running jobs now")
            self._force.set()
        else:
            log.info("stopping: no new claims; %d job(s) running", len(self._tasks))
        self._stopping = True
        self._wake.set()

    @property
    def running(self) -> int:
        """How many jobs are running right now."""
        return len(self._tasks)

    @property
    def listening(self) -> bool:
        return self._listener is not None and not self._listener.is_closed()

    # --- the loop --------------------------------------------------------------------

    async def run(self) -> None:
        if not self.handlers:
            log.error("no job handlers registered; nothing to do")
            return
        described = (
            f"{lane.name} lane {','.join(sorted(lane.kinds))} x{lane.concurrency}" for lane in self.lanes
        )
        log.info("worker %s: %s", self.name, "; ".join(described))
        backoff = self.idle_poll_min_seconds
        upkeep = asyncio.create_task(self._maintain(), name="maintenance") if self.maintenance else None
        try:
            await self._ensure_listening()
            while not self._stopping:
                free = [lane for lane in self.lanes if self._lane_running[lane.name] < lane.concurrency]
                if not free:
                    self._wake.clear()
                    await self._wake.wait()  # a job finished, or stop()
                    continue
                # Clear before claiming so a NOTIFY that lands mid-claim isn't lost.
                self._wake.clear()
                claimed_any = False
                for lane in free:  # one claim per free lane per pass, so no lane starves another
                    if self._stopping:
                        break
                    claimed = await self._claim(sorted(lane.kinds))
                    if claimed is not None:
                        self._start(lane, *claimed)
                        claimed_any = True
                if claimed_any:
                    backoff = self.idle_poll_min_seconds
                    continue
                await self._ensure_listening()
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._wake.wait(), backoff)
                backoff = min(backoff * 2, self.idle_poll_max_seconds)
        finally:
            if upkeep is not None:
                upkeep.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await upkeep
            await self._drain()
            await self._close_listener()
            log.info("worker %s stopped", self.name)

    async def _claim(self, kinds: list[JobKind]) -> tuple[ClaimedJob, str, float] | None:
        self._claims += 1
        worker_id = f"{self.name}:{self._claims}"
        # The lease starts no earlier than this, so it is safe to count from here.
        sent = asyncio.get_running_loop().time()
        try:
            async with self.pool.acquire() as conn:
                job = await claim(
                    conn,
                    worker_id=worker_id,
                    kinds=kinds,
                    lease_seconds=self.lease_seconds,
                    on_dead=self.on_dead,
                )
        except Exception:
            log.exception("claim failed; backing off")
            return None
        return None if job is None else (job, worker_id, sent)

    def _start(self, lane: Lane, job: ClaimedJob, worker_id: str, leased_at: float) -> None:
        task = asyncio.create_task(self._execute(job, worker_id, leased_at), name=f"job-{job.id}")
        self._tasks[task] = (job, worker_id)
        self._lane_running[lane.name] += 1

        def done(t: asyncio.Task[None]) -> None:
            if self._tasks.pop(t, None) is not None:
                self._lane_running[lane.name] -= 1
            self._wake.set()

        task.add_done_callback(done)

    async def _drain(self) -> None:
        if self._tasks:
            log.info("waiting up to %.0f s for %d running job(s)", self.grace_seconds, len(self._tasks))
            loop = asyncio.get_running_loop()
            deadline = loop.time() + self.grace_seconds
            force = asyncio.create_task(self._force.wait())
            try:
                while self._tasks and not self._force.is_set():
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        break
                    await asyncio.wait(
                        [*self._tasks, force], timeout=remaining, return_when=asyncio.FIRST_COMPLETED
                    )
            finally:
                force.cancel()
        leftover = dict(self._tasks)
        if not leftover:
            return
        log.warning("cancelling %d unfinished job(s) and handing them back to the queue", len(leftover))
        for task in leftover:
            task.cancel()  # _execute releases each job as it unwinds
        _, stuck = await asyncio.wait(leftover, timeout=self.cancel_wait_seconds)
        if stuck:
            self.abandoned = len(stuck)
            log.error(
                "%d handler(s) ignored cancellation for %.0f s; releasing their jobs and exiting anyway",
                len(stuck),
                self.cancel_wait_seconds,
            )
            for task in stuck:
                job, worker_id = leftover[task]
                await self._release(job, worker_id)

    # --- one job ---------------------------------------------------------------------

    async def _execute(self, job: ClaimedJob, worker_id: str, leased_at: float) -> None:
        handler = self.handlers[job.kind]
        ctx = JobContext(
            job=job, pool=self.pool, storage=self.storage, settings=self.settings, worker_id=worker_id
        )
        log.info("job %s (%s) attempt %d/%d started", job.id, job.kind, job.attempts, job.max_attempts)

        async def call_handler() -> None:
            await handler(ctx)

        work = asyncio.create_task(call_handler(), name=f"handler-{job.id}")
        lost = asyncio.Event()
        watchdog = asyncio.create_task(
            self._watchdog(job, worker_id, leased_at, work, lost), name=f"watchdog-{job.id}"
        )
        try:
            try:
                await work
            except asyncio.CancelledError:
                if lost.is_set() and not _cancelling():
                    log.warning("job %s: lease lost, handler cancelled; result discarded", job.id)
                    return
                # Shutdown: hand the job back rather than leave it to its lease.
                await self._release(job, worker_id)
                raise
            except LeaseLostError as exc:
                log.warning("job %s: %s; result discarded", job.id, exc)
                return
            except PermanentJobError as exc:
                log.warning("job %s failed permanently: %s", job.id, exc)
                await self._record_failure(job, worker_id, _describe(exc), permanent=True)
                return
            except Exception as exc:
                log.warning("job %s failed (attempt %d): %s", job.id, job.attempts, exc, exc_info=True)
                await self._record_failure(job, worker_id, _describe(exc), permanent=False)
                return
            await self._record_success(job, worker_id)
        finally:
            watchdog.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await watchdog

    async def _watchdog(
        self,
        job: ClaimedJob,
        worker_id: str,
        leased_at: float,
        work: asyncio.Task[None],
        lost: asyncio.Event,
    ) -> None:
        """Heartbeat every lease/3; cancel the handler before an unrenewed lease can expire."""
        loop = asyncio.get_running_loop()
        interval = self.lease_seconds / 3
        safe_for = self.lease_seconds * _LEASE_SAFETY_FRACTION
        deadline = leased_at + safe_for
        next_beat = leased_at + interval
        reason = "the heartbeats stopped getting through"
        while not work.done():
            now = loop.time()
            if now >= deadline:
                break
            if now < next_beat:
                await asyncio.sleep(min(next_beat, deadline) - now)
                continue
            sent = loop.time()
            held: bool | None = None
            try:
                async with asyncio.timeout(max(0.0, min(interval, deadline - sent))):
                    async with self.pool.acquire() as conn:
                        held = await heartbeat(
                            conn, job.id, worker_id=worker_id, lease_seconds=self.lease_seconds
                        )
            except Exception as exc:  # including TimeoutError
                log.warning("job %s: heartbeat failed: %s", job.id, _describe(exc))
            next_beat = sent + interval
            if held is True:
                deadline = sent + safe_for
            elif held is False:
                reason = "another worker holds it now"
                break
        else:
            return  # the handler finished
        log.warning("job %s: cancelling the handler: %s", job.id, reason)
        lost.set()
        work.cancel()

    async def _record_success(self, job: ClaimedJob, worker_id: str) -> None:
        try:
            async with self.pool.acquire() as conn:
                done = await complete(conn, job.id, worker_id=worker_id)
        except Exception:
            log.exception("job %s: could not mark it succeeded; it will be reclaimed", job.id)
            return
        if done:
            log.info("job %s succeeded", job.id)
        else:
            log.warning("job %s finished after its lease was lost; result discarded", job.id)

    async def _record_failure(self, job: ClaimedJob, worker_id: str, error: str, *, permanent: bool) -> None:
        try:
            async with self.pool.acquire() as conn:
                await fail(
                    conn, job.id, worker_id=worker_id, error=error, permanent=permanent, on_dead=self.on_dead
                )
        except Exception:
            log.exception("job %s: could not record the failure; it will be reclaimed", job.id)

    async def _release(self, job: ClaimedJob, worker_id: str) -> None:
        try:
            async with asyncio.timeout(5):
                async with self.pool.acquire() as conn:
                    released = await release(conn, job.id, worker_id=worker_id)
        except Exception as exc:
            log.warning("job %s: could not release it (%s); its lease will expire", job.id, _describe(exc))
            return
        if released:
            log.info("job %s released back to the queue", job.id)

    # --- maintenance ---------------------------------------------------------------------

    async def _maintain(self) -> None:
        """Run `maintenance` now and then every interval until the worker stops."""
        assert self.maintenance is not None
        while not self._stopping:
            try:
                await self.maintenance(self.pool)
            except Exception:
                log.exception("maintenance task failed; trying again next interval")
            await asyncio.sleep(self.maintenance_interval_seconds)

    # --- LISTEN wake-ups -------------------------------------------------------------

    async def _ensure_listening(self) -> None:
        if self.listening:
            return
        loop = asyncio.get_running_loop()
        if loop.time() - self._listen_attempted_at < _LISTEN_RETRY_SECONDS:
            return
        self._listen_attempted_at = loop.time()
        await self._close_listener()
        kinds = set(self.handlers)

        def on_notify(_conn: object, _pid: int, _channel: str, payload: object) -> None:
            if payload in kinds:
                self._wake.set()

        try:
            conn = await asyncpg.connect(self.dsn, timeout=10)
            await conn.add_listener(JOBS_CHANNEL, on_notify)
        except Exception as exc:
            log.warning("cannot LISTEN for new jobs (polling instead): %s", exc)
            return
        self._listener = conn

    async def _close_listener(self) -> None:
        conn, self._listener = self._listener, None
        if conn is not None and not conn.is_closed():
            with contextlib.suppress(Exception):
                await asyncio.wait_for(conn.close(), 5)


def _check_lanes(lanes: Sequence[Lane], handled: set[JobKind]) -> None:
    """Every handled kind is in exactly one lane, and every lane can run something."""
    seen: set[JobKind] = set()
    for lane in lanes:
        if lane.concurrency < 1:
            raise ValueError(f"lane {lane.name}: concurrency must be at least 1")
        if not lane.kinds:
            raise ValueError(f"lane {lane.name} has no kinds")
        if lane.kinds & seen:
            raise ValueError(f"lane {lane.name} repeats kinds {sorted(lane.kinds & seen)}")
        if not lane.kinds <= handled:
            raise ValueError(f"lane {lane.name} has kinds with no handler: {sorted(lane.kinds - handled)}")
        seen |= lane.kinds
    if seen != handled:
        raise ValueError(f"kinds in no lane: {sorted(handled - seen)}")


def _cancelling() -> bool:
    """True if the current task itself is being cancelled (shutdown), not just its handler."""
    task = asyncio.current_task()
    return task is not None and task.cancelling() > 0


def _describe(exc: BaseException) -> str:
    text = str(exc)
    return f"{type(exc).__name__}: {text}" if text else type(exc).__name__


async def serve(
    settings: Settings | None = None,
    *,
    handlers: Mapping[JobKind, Handler] | None = None,
    storage_factory: StorageFactory | None = None,
    worker_settings: WorkerSettings | None = None,
    install_signal_handlers: bool = True,
    on_dead: OnDead | None = None,
    maintenance: Maintenance | None = None,
) -> int:
    """Run the job loop until SIGTERM/SIGINT. Returns a process exit code.

    `handlers` defaults to cutline_worker.handlers.HANDLERS and `storage_factory` to
    S3Storage; tests pass their own handlers and InMemoryStorage. With the default
    handlers, `on_dead` and `maintenance` default to the media hooks and the
    stuck-media backstop in cutline_worker.handlers; with custom handlers they default
    to none.
    """
    s = settings or get_settings()
    ws = worker_settings or WorkerSettings()
    if handlers is None:
        from cutline_worker import handlers as media

        handlers = media.HANDLERS
        on_dead = on_dead or media.on_dead
        maintenance = maintenance or media.media_upkeep(s)
    lanes = lanes_from_settings(ws, sorted(handlers))
    try:
        storage = (storage_factory or s3_storage)(s)
    except Exception as exc:
        log.error("cannot set up storage: %s", exc)
        return 1
    if storage_factory is None:
        log.info(
            "storage: bucket %s at %s (not contacted until a job needs it)",
            s.s3_bucket,
            s.s3_endpoint_url or "the default AWS endpoint",
        )
    try:
        # Each running job (in every lane) may hold one connection for its handler and
        # one for a heartbeat, plus one for the claimer.
        pool = await asyncpg.create_pool(
            dsn=s.database_url,
            min_size=1,
            max_size=max(s.db_pool_max_size, 2 * sum(lane.concurrency for lane in lanes) + 2),
            command_timeout=30,
        )
    except (OSError, TimeoutError, asyncpg.PostgresError) as exc:
        log.error("cannot connect to the database: %s", exc)
        return 1
    assert pool is not None
    worker = Worker(
        pool,
        settings=s,
        storage=storage,
        handlers=handlers,
        lanes=lanes,
        lease_seconds=ws.lease_seconds,
        grace_seconds=ws.grace_seconds,
        idle_poll_max_seconds=ws.idle_poll_max_seconds,
        cancel_wait_seconds=ws.cancel_wait_seconds,
        on_dead=on_dead,
        maintenance=maintenance,
        maintenance_interval_seconds=ws.maintenance_interval_seconds,
    )
    loop = asyncio.get_running_loop()
    signals = (signal.SIGTERM, signal.SIGINT) if install_signal_handlers else ()
    for sig in signals:
        loop.add_signal_handler(sig, worker.stop)
    try:
        await worker.run()
    finally:
        for sig in signals:
            loop.remove_signal_handler(sig)
        if worker.abandoned:
            pool.terminate()  # a stuck handler may never give its connection back
        else:
            await pool.close()
    return 0


async def run(settings: Settings | None = None) -> int:
    """Preflight check: connect, ping, disconnect. Returns a process exit code."""
    s = settings or get_settings()
    try:
        async with pool_context(s) as pool:
            if not await health.ping(pool):
                log.error("database did not answer")
                return 1
    except (OSError, TimeoutError, asyncpg.PostgresError) as exc:
        log.error("cannot connect to the database: %s", exc)
        return 1
    log.info("connected to the database")
    return 0


def main(
    *,
    handlers: Mapping[JobKind, Handler] | None = None,
    storage_factory: StorageFactory | None = None,
    worker_settings: WorkerSettings | None = None,
    on_dead: OnDead | None = None,
    maintenance: Maintenance | None = None,
) -> None:
    """Process entry point (`python -m cutline_worker`). Arguments are for tests."""
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    code = loop.run_until_complete(
        serve(
            handlers=handlers,
            storage_factory=storage_factory,
            worker_settings=worker_settings,
            on_dead=on_dead,
            maintenance=maintenance,
        )
    )
    # asyncio.run() would wait forever for a handler that ignores cancellation, so
    # exit without it; its uncommitted work rolls back when the connection drops.
    pending = [t for t in asyncio.all_tasks(loop) if not t.done()]
    if pending:
        log.error("exiting with %d task(s) still running", len(pending))
        logging.shutdown()
        os._exit(code)
    loop.run_until_complete(loop.shutdown_asyncgens())
    loop.close()
    sys.exit(code)


if __name__ == "__main__":
    main()
