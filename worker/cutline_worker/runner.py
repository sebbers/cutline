"""Worker entry point and job loop. Owned by Track B (job queue).

`python -m cutline_worker` runs `serve()`: claim jobs from the Postgres queue, run
their handlers with a heartbeat, and record the outcome.

How it waits for work. One claimer loop claims a job whenever a slot is free. When
there is nothing to claim it sleeps with exponential backoff (50 ms doubling to
`idle_poll_max_seconds`, 5 s by default), and a dedicated asyncpg connection LISTENs
on `JOBS_CHANNEL`, which `enqueue` notifies on commit, so a new job wakes the loop at
once. Polling stays as the safety net: it covers retries whose run_after has passed,
leases that expired on a dead worker, and any time the LISTEN connection is down
(it is re-opened opportunistically while idle). An idle worker costs one indexed
query every few seconds.

How a job runs. Each claim gets its own fencing id (`locked_by`), so a stale run can
never complete or fail a job that was reclaimed, even by this same process. While
the handler runs, a background task heartbeats every lease/3. If a heartbeat finds
the lease gone (another worker reclaimed the job), or the heartbeats keep failing
for a whole lease, the handler is cancelled and its result is discarded. A handler
that raises PermanentJobError dead-letters the job; any other exception is a retry
with backoff (see cutline_core.queue). Nothing a handler does can crash the loop.

Shutdown. SIGTERM or SIGINT stops claiming at once. Running jobs get
`grace_seconds` (30 s by default) to finish; a second signal ends the grace period
early. Jobs still running after that are cancelled and left as they are: "running"
with a lease that is no longer renewed. Once the lease expires, any worker reclaims
the job and runs it again (that counts as an attempt), which is why handlers must be
idempotent (C2) and must not mark anything ready before it is fully written (C10).
A SIGKILL takes the same path minus the grace period.

Nothing here imports faster-whisper; transcription code loads it lazily.
"""

from __future__ import annotations

import asyncio
import contextlib
import importlib
import logging
import os
import signal
import socket
import sys
import uuid
from collections.abc import AsyncIterator, Callable, Mapping
from typing import cast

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
    PermanentJobError,
    claim,
    complete,
    fail,
    heartbeat,
)
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import Storage

log = logging.getLogger("cutline_worker")

StorageFactory = Callable[[Settings], Storage]

_IDLE_POLL_MIN_SECONDS = 0.05
_LISTEN_RETRY_SECONDS = 5.0


class WorkerSettings(BaseSettings):
    """Runner tuning from CUTLINE_WORKER_* environment variables."""

    model_config = SettingsConfigDict(env_prefix="CUTLINE_WORKER_", env_file=".env", extra="ignore")

    # Whisper is CPU-bound, so one job at a time per process is the default.
    concurrency: int = Field(default=1, ge=1)
    lease_seconds: int = Field(default=DEFAULT_LEASE_SECONDS, ge=1)
    grace_seconds: float = Field(default=30.0, ge=0)
    idle_poll_max_seconds: float = Field(default=5.0, gt=0)


def s3_storage(settings: Settings) -> Storage:
    """The default storage factory: Track A's S3Storage, imported only at startup."""
    module = importlib.import_module("cutline_core.storage_s3")
    name = "S3Storage"
    cls = getattr(module, name, None)
    if cls is None:
        raise RuntimeError("cutline_core.storage_s3.S3Storage is not available")
    return cast(Storage, cls(settings))


@contextlib.asynccontextmanager
async def _acquire(pool: asyncpg.Pool) -> AsyncIterator[asyncpg.Connection]:
    async with pool.acquire() as proxy:
        yield cast(asyncpg.Connection, proxy)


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
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
        grace_seconds: float = 30.0,
        idle_poll_max_seconds: float = 5.0,
        name: str | None = None,
    ) -> None:
        if concurrency < 1:
            raise ValueError("concurrency must be at least 1")
        self.pool = pool
        self.settings = settings
        self.storage = storage
        self.handlers = dict(handlers)
        self.dsn = dsn or settings.database_url
        self.concurrency = concurrency
        self.lease_seconds = lease_seconds
        self.grace_seconds = grace_seconds
        self.idle_poll_max_seconds = idle_poll_max_seconds
        self.name = name or f"{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}"
        self._claims = 0
        self._tasks: set[asyncio.Task[None]] = set()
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
        kinds: list[JobKind] = sorted(self.handlers)
        if not kinds:
            log.error("no job handlers registered; nothing to do")
            return
        log.info("worker %s: kinds=%s concurrency=%d", self.name, ",".join(kinds), self.concurrency)
        backoff = _IDLE_POLL_MIN_SECONDS
        try:
            await self._ensure_listening()
            while not self._stopping:
                if len(self._tasks) >= self.concurrency:
                    self._wake.clear()
                    await self._wake.wait()  # a job finished, or stop()
                    continue
                # Clear before claiming so a NOTIFY that lands mid-claim isn't lost.
                self._wake.clear()
                claimed = await self._claim(kinds)
                if claimed is not None:
                    self._start(*claimed)
                    backoff = _IDLE_POLL_MIN_SECONDS
                    continue
                await self._ensure_listening()
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._wake.wait(), backoff)
                backoff = min(backoff * 2, self.idle_poll_max_seconds)
        finally:
            await self._drain()
            await self._close_listener()
            log.info("worker %s stopped", self.name)

    async def _claim(self, kinds: list[JobKind]) -> tuple[ClaimedJob, str] | None:
        self._claims += 1
        worker_id = f"{self.name}:{self._claims}"
        try:
            async with _acquire(self.pool) as conn:
                job = await claim(conn, worker_id=worker_id, kinds=kinds, lease_seconds=self.lease_seconds)
        except Exception:
            log.exception("claim failed; backing off")
            return None
        return None if job is None else (job, worker_id)

    def _start(self, job: ClaimedJob, worker_id: str) -> None:
        task = asyncio.create_task(self._execute(job, worker_id), name=f"job-{job.id}")
        self._tasks.add(task)

        def done(t: asyncio.Task[None]) -> None:
            self._tasks.discard(t)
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
        leftover = list(self._tasks)
        if leftover:
            log.warning(
                "cancelling %d unfinished job(s); their leases will expire and they will be reclaimed",
                len(leftover),
            )
            for task in leftover:
                task.cancel()
            await asyncio.gather(*leftover, return_exceptions=True)

    # --- one job ---------------------------------------------------------------------

    async def _execute(self, job: ClaimedJob, worker_id: str) -> None:
        handler = self.handlers[job.kind]
        ctx = JobContext(
            job=job, pool=self.pool, storage=self.storage, settings=self.settings, worker_id=worker_id
        )
        log.info("job %s (%s) attempt %d/%d started", job.id, job.kind, job.attempts, job.max_attempts)

        async def call_handler() -> None:
            await handler(ctx)

        work = asyncio.create_task(call_handler(), name=f"handler-{job.id}")
        lost = asyncio.Event()
        beat = asyncio.create_task(self._heartbeat(job, worker_id, work, lost), name=f"heartbeat-{job.id}")
        try:
            try:
                await work
            except asyncio.CancelledError:
                if lost.is_set() and not _cancelling():
                    log.warning("job %s: lease lost, handler cancelled; result discarded", job.id)
                    return
                raise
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
            beat.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await beat

    async def _heartbeat(
        self, job: ClaimedJob, worker_id: str, work: asyncio.Task[None], lost: asyncio.Event
    ) -> None:
        loop = asyncio.get_running_loop()
        interval = self.lease_seconds / 3
        last_ok = loop.time()
        while not work.done():
            await asyncio.sleep(interval)
            held: bool | None
            try:
                async with _acquire(self.pool) as conn:
                    held = await asyncio.wait_for(
                        heartbeat(conn, job.id, worker_id=worker_id, lease_seconds=self.lease_seconds),
                        timeout=interval,
                    )
            except Exception as exc:
                log.warning("job %s: heartbeat failed: %s", job.id, exc)
                held = None
            if held:
                last_ok = loop.time()
                continue
            if held is False or loop.time() - last_ok >= self.lease_seconds:
                lost.set()
                work.cancel()
                return

    async def _record_success(self, job: ClaimedJob, worker_id: str) -> None:
        try:
            async with _acquire(self.pool) as conn:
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
            async with _acquire(self.pool) as conn:
                await fail(conn, job.id, worker_id=worker_id, error=error, permanent=permanent)
        except Exception:
            log.exception("job %s: could not record the failure; it will be reclaimed", job.id)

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
) -> int:
    """Run the job loop until SIGTERM/SIGINT. Returns a process exit code.

    `handlers` defaults to cutline_worker.handlers.HANDLERS and `storage_factory` to
    S3Storage; tests pass their own handlers and InMemoryStorage.
    """
    s = settings or get_settings()
    ws = worker_settings or WorkerSettings()
    if handlers is None:
        from cutline_worker.handlers import HANDLERS

        handlers = HANDLERS
    try:
        storage = (storage_factory or s3_storage)(s)
    except Exception as exc:
        log.error("cannot set up storage: %s", exc)
        return 1
    try:
        # Each running job may hold one connection for its handler and one for a
        # heartbeat, plus one for the claimer.
        pool = await asyncpg.create_pool(
            dsn=s.database_url,
            min_size=1,
            max_size=max(s.db_pool_max_size, 2 * ws.concurrency + 2),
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
        concurrency=ws.concurrency,
        lease_seconds=ws.lease_seconds,
        grace_seconds=ws.grace_seconds,
        idle_poll_max_seconds=ws.idle_poll_max_seconds,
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


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    sys.exit(asyncio.run(serve()))


if __name__ == "__main__":
    main()
