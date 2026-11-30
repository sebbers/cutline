"""Track B: the worker runner against real Postgres (C1, C10).

Runs in a throwaway, migrated database. In-process tests drive `Worker` directly;
the crash tests run real worker processes (`serve()` with test handlers) and SIGKILL
them. Every child process is killed and reaped by the `spawn` fixture, whatever the
test outcome.
"""

from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
import textwrap
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, cast
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from cutline_core import queue
from cutline_core.models.jobs import JobKind
from cutline_core.queue import Handler, JobContext, PermanentJobError
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage
from cutline_worker.runner import Worker, serve

pytestmark = pytest.mark.db

ALEMBIC_INI = Path(__file__).resolve().parents[2] / "api" / "alembic.ini"
UPGRADE = ("upgrade", "head")


def _with_database(url: str, name: str) -> str:
    return urlunsplit(urlsplit(url)._replace(path=f"/{name}"))


@pytest.fixture(scope="module")
async def dsn() -> AsyncIterator[str]:
    base = get_settings().database_url
    name = f"cutline_btest_{uuid.uuid4().hex[:12]}"
    admin = await asyncpg.connect(_with_database(base, "postgres"))
    try:
        await admin.execute(f'CREATE DATABASE "{name}"')
        url = _with_database(base, name)
        proc = await asyncio.to_thread(
            subprocess.run,
            [sys.executable, "-m", "alembic", "-c", str(ALEMBIC_INI), "-x", f"dburl={url}", *UPGRADE],
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert proc.returncode == 0, proc.stderr
        conn = await asyncpg.connect(url)
        try:
            await conn.execute(
                "CREATE TABLE b_runs (job_id uuid NOT NULL, worker_id text NOT NULL, finished boolean)"
            )
        finally:
            await conn.close()
        yield url
    finally:
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()


@pytest.fixture
async def pool(dsn: str) -> AsyncIterator[asyncpg.Pool]:
    p = await asyncpg.create_pool(dsn, min_size=1, max_size=20)
    assert p is not None
    await p.execute("TRUNCATE jobs, users, b_runs CASCADE")
    try:
        yield p
    finally:
        await p.close()


async def _enqueue(pool: asyncpg.Pool, kind: JobKind = "probe", **kw: Any) -> uuid.UUID:
    async with pool.acquire() as proxy:
        conn = cast(asyncpg.Connection, proxy)
        return await queue.enqueue(conn, kind=kind, payload=kw.pop("payload", {}), **kw)


async def _eventually(check: Callable[[], Awaitable[bool]], within: float, what: str) -> None:
    deadline = time.monotonic() + within
    while time.monotonic() < deadline:
        if await check():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out after {within} s waiting for {what}")


async def _job(pool: asyncpg.Pool, job_id: uuid.UUID) -> asyncpg.Record:
    row = await pool.fetchrow("SELECT * FROM jobs WHERE id = $1", job_id)
    assert row is not None
    return row


def _state_is(pool: asyncpg.Pool, job_id: uuid.UUID, state: str) -> Callable[[], Awaitable[bool]]:
    async def check() -> bool:
        return bool(await pool.fetchval("SELECT state = $2 FROM jobs WHERE id = $1", job_id, state))

    return check


@asynccontextmanager
async def _worker(
    pool: asyncpg.Pool, dsn: str, handlers: Mapping[JobKind, Handler], **kw: Any
) -> AsyncIterator[Worker]:
    kw.setdefault("idle_poll_max_seconds", 0.1)
    worker = Worker(
        pool,
        settings=Settings(database_url=dsn),
        storage=InMemoryStorage(),
        handlers=handlers,
        dsn=dsn,
        **kw,
    )
    task = asyncio.create_task(worker.run())
    try:
        yield worker
    finally:
        worker.stop()
        worker.stop()  # skip the grace period on the way out
        await asyncio.wait_for(task, 10)


# --- in-process: outcomes, concurrency, heartbeats, shutdown ------------------------------


async def test_outcomes_and_the_loop_survives_handler_errors(pool: asyncpg.Pool, dsn: str) -> None:
    seen: list[JobContext] = []

    async def ok(ctx: JobContext) -> None:
        seen.append(ctx)

    async def not_media(ctx: JobContext) -> None:
        raise PermanentJobError("not a media file")

    async def flaky(ctx: JobContext) -> None:
        raise ValueError("network blip")

    handlers: dict[JobKind, Handler] = {"probe": ok, "transcribe": not_media, "peaks": flaky}
    good = await _enqueue(pool, "probe", payload={"media_id": "m"})
    bad = await _enqueue(pool, "transcribe")
    retry = await _enqueue(pool, "peaks")
    unhandled = await _enqueue(pool, "export")
    async with _worker(pool, dsn, handlers) as worker:
        await _eventually(_state_is(pool, good, "succeeded"), 10, "the probe job")
        await _eventually(_state_is(pool, bad, "dead"), 10, "the permanent failure")

        async def retried() -> bool:
            row = await _job(pool, retry)
            return bool(row["state"] == "queued" and row["attempts"] == 1)

        await _eventually(retried, 10, "the retryable failure")
        # The loop is still alive after both errors: it picks up new work.
        again = await _enqueue(pool, "probe")
        await _eventually(_state_is(pool, again, "succeeded"), 10, "a job after the errors")
        assert worker.running == 0

    assert (await _job(pool, bad))["last_error"] == "PermanentJobError: not a media file"
    assert (await _job(pool, retry))["last_error"] == "ValueError: network blip"
    # No handler for export, so it was never claimed.
    assert (await _job(pool, unhandled))["state"] == "queued"
    assert (await _job(pool, unhandled))["attempts"] == 0

    ctx = seen[0]
    assert ctx.job.id == good and dict(ctx.job.payload) == {"media_id": "m"}
    assert isinstance(ctx.storage, InMemoryStorage) and ctx.pool is pool
    assert ctx.worker_id == (await _job(pool, good))["locked_by"]


async def test_concurrency_limit(pool: asyncpg.Pool, dsn: str) -> None:
    active = 0
    peak = 0

    async def slow(ctx: JobContext) -> None:
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.3)
        active -= 1

    ids = [await _enqueue(pool) for _ in range(7)]
    async with _worker(pool, dsn, {"probe": slow}, concurrency=3):

        async def all_done() -> bool:
            n = await pool.fetchval("SELECT count(*) FROM jobs WHERE state = 'succeeded'")
            return bool(n == len(ids))

        await _eventually(all_done, 15, "all jobs")
    assert peak == 3


async def test_heartbeat_keeps_a_long_job_from_being_reclaimed(pool: asyncpg.Pool, dsn: str) -> None:
    runs: list[str] = []

    async def long(ctx: JobContext) -> None:
        runs.append(ctx.worker_id)
        await asyncio.sleep(2.5)  # well past the 1 s lease

    job_id = await _enqueue(pool)
    async with (
        _worker(pool, dsn, {"probe": long}, lease_seconds=1),
        _worker(pool, dsn, {"probe": long}, lease_seconds=1),
    ):
        await _eventually(_state_is(pool, job_id, "succeeded"), 10, "the long job")
    assert len(runs) == 1
    assert (await _job(pool, job_id))["attempts"] == 1


async def test_lost_lease_cancels_the_handler(pool: asyncpg.Pool, dsn: str) -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def forever(ctx: JobContext) -> None:
        started.set()
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    job_id = await _enqueue(pool)
    async with _worker(pool, dsn, {"probe": forever}, lease_seconds=3) as worker:
        await asyncio.wait_for(started.wait(), 10)
        # Another worker "reclaims" the job.
        await pool.execute("UPDATE jobs SET locked_by = 'thief' WHERE id = $1", job_id)
        await asyncio.wait_for(cancelled.wait(), 5)  # heartbeats run every 1 s
        await _eventually(lambda: _true(worker.running == 0), 5, "the slot to free up")
    row = await _job(pool, job_id)
    # The runner did not fail or complete a job it no longer holds.
    assert (row["state"], row["locked_by"], row["last_error"]) == ("running", "thief", None)


async def _true(value: bool) -> bool:
    return value


async def test_graceful_shutdown_finishes_running_jobs_and_claims_nothing_new(
    pool: asyncpg.Pool, dsn: str
) -> None:
    started = asyncio.Event()

    async def short(ctx: JobContext) -> None:
        started.set()
        await asyncio.sleep(0.5)

    first = await _enqueue(pool)
    worker = Worker(
        pool,
        settings=Settings(database_url=dsn),
        storage=InMemoryStorage(),
        handlers={"probe": short},
        dsn=dsn,
        grace_seconds=10,
        idle_poll_max_seconds=0.1,
    )
    task = asyncio.create_task(worker.run())
    await asyncio.wait_for(started.wait(), 10)
    second = await _enqueue(pool)
    worker.stop()
    await asyncio.wait_for(task, 10)
    assert (await _job(pool, first))["state"] == "succeeded"
    assert (await _job(pool, second))["state"] == "queued"


async def test_shutdown_after_grace_leaves_the_job_to_its_lease(pool: asyncpg.Pool, dsn: str) -> None:
    started = asyncio.Event()

    async def forever(ctx: JobContext) -> None:
        started.set()
        await asyncio.sleep(3600)

    async def quick(ctx: JobContext) -> None:
        return None

    job_id = await _enqueue(pool)
    worker = Worker(
        pool,
        settings=Settings(database_url=dsn),
        storage=InMemoryStorage(),
        handlers={"probe": forever},
        dsn=dsn,
        lease_seconds=1,
        grace_seconds=0.3,
        idle_poll_max_seconds=0.1,
    )
    task = asyncio.create_task(worker.run())
    await asyncio.wait_for(started.wait(), 10)
    began = time.monotonic()
    worker.stop()
    await asyncio.wait_for(task, 5)
    assert 0.25 <= time.monotonic() - began < 3
    row = await _job(pool, job_id)
    assert row["state"] == "running" and row["lease_until"] is not None

    async with _worker(pool, dsn, {"probe": quick}, lease_seconds=1):
        await _eventually(_state_is(pool, job_id, "succeeded"), 10, "the reclaimed job")
    assert (await _job(pool, job_id))["attempts"] == 2


async def test_notify_wakes_an_idle_worker(pool: asyncpg.Pool, dsn: str) -> None:
    started = asyncio.Event()

    async def note(ctx: JobContext) -> None:
        started.set()

    async with _worker(pool, dsn, {"probe": note}, idle_poll_max_seconds=30) as worker:
        await _eventually(lambda: _true(worker.listening), 5, "the LISTEN connection")
        # Idle long enough that the poll backoff has grown past 3 s.
        await asyncio.sleep(3.5)
        began = time.monotonic()
        await _enqueue(pool)
        await asyncio.wait_for(started.wait(), 10)
        assert time.monotonic() - began < 1.0


async def test_serve_returns_1_when_storage_is_unavailable(dsn: str) -> None:
    def broken(_: Settings) -> InMemoryStorage:
        raise RuntimeError("no bucket")

    rc = await serve(
        Settings(database_url=dsn),
        handlers={},
        storage_factory=broken,
        install_signal_handlers=False,
    )
    assert rc == 1


# --- real processes: C1 across processes, SIGKILL, C10 -------------------------------------

WORKER_SCRIPT = textwrap.dedent(
    """
    import asyncio, os, pathlib, sys
    from cutline_core.settings import Settings
    from cutline_core.storage import InMemoryStorage
    from cutline_worker.runner import WorkerSettings, serve

    MODE = os.environ["B_MODE"]
    MARKS = pathlib.Path(os.environ["B_MARKS"])

    async def record(ctx):
        await ctx.pool.execute(
            "INSERT INTO b_runs (job_id, worker_id, finished) VALUES ($1, $2, false)",
            ctx.job.id, ctx.worker_id)
        if MODE == "hang" and ctx.job.attempts == 1:
            await asyncio.sleep(3600)
        await asyncio.sleep(0.005)
        await ctx.pool.execute(
            "UPDATE b_runs SET finished = true WHERE job_id = $1 AND worker_id = $2",
            ctx.job.id, ctx.worker_id)

    async def transcribe(ctx):
        # A transcript and its words, then media "ready", all in one transaction (C10).
        media_id = ctx.job.payload["media_id"]
        async with ctx.pool.acquire() as conn, conn.transaction():
            tid = await conn.fetchval(
                "INSERT INTO transcripts (media_id, version, model, job_id)"
                " VALUES ($1, 1, 'test', $2) RETURNING id", media_id, ctx.job.id)
            for i in range(25):
                await conn.execute(
                    "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms)"
                    " VALUES ($1, $2, 'w', $3, $4)", tid, i, i * 100, i * 100 + 80)
            if ctx.job.attempts == 1:
                (MARKS / str(ctx.job.id)).touch()  # partial write done, not committed
                await asyncio.sleep(3600)
            for i in range(25, 50):
                await conn.execute(
                    "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms)"
                    " VALUES ($1, $2, 'w', $3, $4)", tid, i, i * 100, i * 100 + 80)
            await conn.execute(
                "UPDATE media SET state = 'ready', duration_ms = 5000 WHERE id = $1", media_id)

    handler = transcribe if MODE == "c10" else record
    ws = WorkerSettings(
        concurrency=int(os.environ.get("B_CONCURRENCY", "1")),
        lease_seconds=int(os.environ.get("B_LEASE", "60")),
        grace_seconds=5,
        idle_poll_max_seconds=0.2,
    )
    rc = asyncio.run(serve(
        Settings(),
        handlers={"probe": handler, "transcribe": handler},
        storage_factory=lambda s: InMemoryStorage(),
        worker_settings=ws,
    ))
    sys.exit(rc)
    """
)

Spawn = Callable[..., Awaitable[asyncio.subprocess.Process]]


@pytest.fixture
async def spawn(dsn: str, tmp_path: Path) -> AsyncIterator[Spawn]:
    procs: list[asyncio.subprocess.Process] = []
    marks = tmp_path / "marks"
    marks.mkdir()

    async def start(mode: str, **env: str) -> asyncio.subprocess.Process:
        log_path = tmp_path / f"worker-{len(procs)}.log"
        full_env = {
            **os.environ,
            "CUTLINE_DATABASE_URL": dsn,
            "B_MODE": mode,
            "B_MARKS": str(marks),
            **{f"B_{k.upper()}": v for k, v in env.items()},
        }
        with log_path.open("wb") as log_file:
            proc = await asyncio.create_subprocess_exec(
                sys.executable,
                "-c",
                WORKER_SCRIPT,
                env=full_env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        procs.append(proc)
        return proc

    try:
        yield start
    finally:
        for proc in procs:
            if proc.returncode is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            await asyncio.wait_for(proc.wait(), 10)
        _print_logs(tmp_path)


def _print_logs(tmp_path: Path) -> None:
    """pytest only shows this output when the test fails."""
    for log_path in sorted(tmp_path.glob("worker-*.log")):
        print(f"--- {log_path.name} ---\n{log_path.read_text(errors='replace')[-4000:]}")


async def test_c1_parallel_worker_processes_run_each_job_exactly_once(
    pool: asyncpg.Pool, spawn: Spawn
) -> None:
    ids = {await _enqueue(pool, payload={"i": i}) for i in range(200)}
    workers = [await spawn("record", concurrency="2") for _ in range(4)]

    async def all_done() -> bool:
        n = await pool.fetchval("SELECT count(*) FROM jobs WHERE state = 'succeeded'")
        return bool(n == len(ids))

    await _eventually(all_done, 40, "all 200 jobs")
    for proc in workers:
        proc.send_signal(signal.SIGTERM)
    codes = await asyncio.wait_for(asyncio.gather(*(p.wait() for p in workers)), 15)
    assert codes == [0, 0, 0, 0]

    rows = await pool.fetch("SELECT job_id, count(*) AS n FROM b_runs GROUP BY job_id")
    assert {r["job_id"] for r in rows} == ids
    assert {r["n"] for r in rows} == {1}
    processes = await pool.fetchval("SELECT count(DISTINCT split_part(worker_id, ':', 2)) FROM b_runs")
    assert processes > 1  # the work really was spread over processes
    assert await pool.fetchval("SELECT max(attempts) FROM jobs") == 1


async def test_sigkilled_worker_job_is_reclaimed_and_finished_once(pool: asyncpg.Pool, spawn: Spawn) -> None:
    job_id = await _enqueue(pool)
    doomed = await spawn("hang", lease="1")

    async def started() -> bool:
        return bool(await pool.fetchval("SELECT count(*) FROM b_runs WHERE job_id = $1", job_id))

    await _eventually(started, 20, "the first worker to start the job")
    doomed.kill()
    await asyncio.wait_for(doomed.wait(), 10)
    assert (await _job(pool, job_id))["state"] == "running"  # nobody finished it

    await spawn("hang", lease="1")  # attempt 2 doesn't hang
    await _eventually(_state_is(pool, job_id, "succeeded"), 20, "the reclaimed job")
    row = await _job(pool, job_id)
    assert row["attempts"] == 2
    runs = await pool.fetch("SELECT worker_id, finished FROM b_runs WHERE job_id = $1", job_id)
    assert sorted(r["finished"] for r in runs) == [False, True]  # killed once, finished once


async def test_c10_killed_mid_write_leaves_nothing_ready(
    pool: asyncpg.Pool, spawn: Spawn, tmp_path: Path
) -> None:
    user_id = await pool.fetchval("INSERT INTO users (email) VALUES ('c10@example.com') RETURNING id")
    project_id = await pool.fetchval(
        "INSERT INTO projects (owner_id, title) VALUES ($1, 'C10') RETURNING id", user_id
    )
    media_id = await pool.fetchval(
        """
        INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes)
        VALUES ($1, 'transcribing', $2, 'talk.mp3', 'audio/mpeg', 1000) RETURNING id
        """,
        project_id,
        f"media/{uuid.uuid4()}",
    )
    job_id = await _enqueue(pool, "transcribe", payload={"media_id": str(media_id)}, project_id=project_id)
    doomed = await spawn("c10", lease="1")
    marker = tmp_path / "marks" / str(job_id)
    await _eventually(lambda: _true(marker.exists()), 20, "the partial write")
    doomed.kill()
    await asyncio.wait_for(doomed.wait(), 10)

    # Killed between the partial write and "ready": nothing is visible, nothing is ready.
    assert (await _job(pool, job_id))["state"] == "running"
    assert await pool.fetchval("SELECT count(*) FROM transcripts") == 0
    assert await pool.fetchval("SELECT count(*) FROM words") == 0
    assert await pool.fetchval("SELECT state FROM media WHERE id = $1", media_id) == "transcribing"

    # After the lease expires another worker reruns it and the result is whole.
    await spawn("c10", lease="1")
    await _eventually(_state_is(pool, job_id, "succeeded"), 20, "the rerun")
    assert await pool.fetchval("SELECT count(*) FROM transcripts WHERE job_id = $1", job_id) == 1
    assert await pool.fetchval("SELECT count(*) FROM words") == 50
    assert await pool.fetchval("SELECT state FROM media WHERE id = $1", media_id) == "ready"
