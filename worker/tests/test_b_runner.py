"""Track B: the worker runner against real Postgres (C1, C10).

Runs in a throwaway, migrated database. In-process tests drive `Worker` directly;
the crash tests run real worker processes (`serve()` with test handlers) and SIGKILL
them. Every child process is killed and reaped by the `spawn` fixture, whatever the
test outcome.
"""

from __future__ import annotations

import asyncio
import contextlib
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
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from cutline_core import queue
from cutline_core.models.jobs import JobKind
from cutline_core.queue import Handler, JobContext, PermanentJobError
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage
from cutline_worker.runner import Lane, Worker, WorkerSettings, lanes_from_settings, serve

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
    async with pool.acquire() as conn:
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
    three = asyncio.Event()

    async def slow(ctx: JobContext) -> None:
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        if active == 3:
            three.set()
        await asyncio.wait_for(three.wait(), 20)  # hold the slot until 3 run together
        await asyncio.sleep(0.05)
        active -= 1

    ids = [await _enqueue(pool) for _ in range(7)]
    async with _worker(pool, dsn, {"probe": slow}, concurrency=3):

        async def all_done() -> bool:
            n = await pool.fetchval("SELECT count(*) FROM jobs WHERE state = 'succeeded'")
            return bool(n == len(ids))

        await _eventually(all_done, 30, "all jobs")
    assert peak == 3


async def test_heartbeat_keeps_a_long_job_from_being_reclaimed(pool: asyncpg.Pool, dsn: str) -> None:
    runs: list[str] = []

    async def long(ctx: JobContext) -> None:
        runs.append(ctx.worker_id)
        await asyncio.sleep(5)  # 2.5 leases

    job_id = await _enqueue(pool)
    async with (
        _worker(pool, dsn, {"probe": long}, lease_seconds=2),
        _worker(pool, dsn, {"probe": long}, lease_seconds=2),
    ):
        await _eventually(_state_is(pool, job_id, "succeeded"), 20, "the long job")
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
        await asyncio.wait_for(cancelled.wait(), 10)  # heartbeats run every 1 s
        await _eventually(lambda: _true(worker.running == 0), 10, "the slot to free up")
    row = await _job(pool, job_id)
    # The runner did not fail, complete or release a job it no longer holds.
    assert (row["state"], row["locked_by"], row["last_error"]) == ("running", "thief", None)


async def test_frozen_heartbeat_cancels_the_handler_before_the_lease_expires(
    pool: asyncpg.Pool, dsn: str
) -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()
    still_leased: list[bool] = []

    async def forever(ctx: JobContext) -> None:
        started.set()
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            # Checked against the database clock while the job row is still locked.
            still_leased.append(
                await blocker.fetchval(
                    "SELECT clock_timestamp() < lease_until FROM jobs WHERE id = $1", job_id
                )
            )
            cancelled.set()
            raise

    job_id = await _enqueue(pool)
    blocker = await asyncpg.connect(dsn)
    try:
        async with _worker(pool, dsn, {"probe": forever}, lease_seconds=3):
            await asyncio.wait_for(started.wait(), 10)
            # Freeze heartbeats: hold the job row lock, so every heartbeat UPDATE blocks.
            tx = blocker.transaction()
            await tx.start()
            await blocker.execute("SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", job_id)
            await asyncio.wait_for(cancelled.wait(), 10)
            await tx.rollback()
        assert still_leased == [True]
        row = await _job(pool, job_id)
        assert row["state"] == "running" and row["last_error"] is None  # left to its lease
    finally:
        await blocker.close()


async def test_lease_lost_error_from_assert_held_discards_the_result(pool: asyncpg.Pool, dsn: str) -> None:
    stolen = asyncio.Event()
    finished = asyncio.Event()

    async def commit_at_the_end(ctx: JobContext) -> None:
        await asyncio.wait_for(stolen.wait(), 10)
        try:
            async with ctx.pool.acquire() as conn, conn.transaction():
                await conn.execute(
                    "INSERT INTO b_runs (job_id, worker_id, finished) VALUES ($1, $2, true)",
                    ctx.job.id,
                    ctx.worker_id,
                )
                await queue.assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)
        finally:
            finished.set()

    job_id = await _enqueue(pool)
    async with _worker(pool, dsn, {"probe": commit_at_the_end}, lease_seconds=30) as worker:
        await _eventually(_state_is(pool, job_id, "running"), 10, "the claim")
        await pool.execute("UPDATE jobs SET locked_by = 'thief' WHERE id = $1", job_id)
        stolen.set()
        await asyncio.wait_for(finished.wait(), 10)
        await _eventually(lambda: _true(worker.running == 0), 10, "the slot to free up")
    assert await pool.fetchval("SELECT count(*) FROM b_runs") == 0  # rolled back
    row = await _job(pool, job_id)
    assert (row["state"], row["locked_by"], row["last_error"]) == ("running", "thief", None)


async def _true(value: bool) -> bool:
    return value


def _make_worker(pool: asyncpg.Pool, dsn: str, handlers: Mapping[JobKind, Handler], **kw: Any) -> Worker:
    kw.setdefault("idle_poll_max_seconds", 0.1)
    return Worker(
        pool, settings=Settings(database_url=dsn), storage=InMemoryStorage(), handlers=handlers, dsn=dsn, **kw
    )


async def test_graceful_shutdown_finishes_running_jobs_and_claims_nothing_new(
    pool: asyncpg.Pool, dsn: str
) -> None:
    started = asyncio.Event()

    async def short(ctx: JobContext) -> None:
        started.set()
        await asyncio.sleep(0.5)

    first = await _enqueue(pool)
    worker = _make_worker(pool, dsn, {"probe": short}, grace_seconds=20)
    task = asyncio.create_task(worker.run())
    await asyncio.wait_for(started.wait(), 10)
    second = await _enqueue(pool)
    worker.stop()
    await asyncio.wait_for(task, 20)
    assert (await _job(pool, first))["state"] == "succeeded"
    assert (await _job(pool, second))["state"] == "queued"


async def test_shutdown_after_grace_releases_the_job(pool: asyncpg.Pool, dsn: str) -> None:
    started = asyncio.Event()

    async def forever(ctx: JobContext) -> None:
        started.set()
        await asyncio.sleep(3600)

    async def quick(ctx: JobContext) -> None:
        return None

    job_id = await _enqueue(pool)
    worker = _make_worker(pool, dsn, {"probe": forever}, lease_seconds=60, grace_seconds=0.3)
    task = asyncio.create_task(worker.run())
    await asyncio.wait_for(started.wait(), 10)
    began = time.monotonic()
    worker.stop()
    await asyncio.wait_for(task, 10)
    assert time.monotonic() - began >= 0.25  # the grace period was honoured
    row = await _job(pool, job_id)
    # Handed back: due now, attempt not counted, no 60 s lease to wait out.
    assert (row["state"], row["attempts"], row["locked_by"], row["lease_until"]) == ("queued", 0, None, None)

    async with _worker(pool, dsn, {"probe": quick}, lease_seconds=60):
        await _eventually(_state_is(pool, job_id, "succeeded"), 10, "the rerun")
    assert (await _job(pool, job_id))["attempts"] == 1


async def test_handler_that_ignores_cancellation_cannot_hang_shutdown(pool: asyncpg.Pool, dsn: str) -> None:
    started = asyncio.Event()
    let_go = asyncio.Event()

    async def stubborn(ctx: JobContext) -> None:
        started.set()
        while not let_go.is_set():
            try:
                await asyncio.sleep(0.05)
            except asyncio.CancelledError:
                pass  # what handlers must not do

    job_id = await _enqueue(pool)
    worker = _make_worker(pool, dsn, {"probe": stubborn}, grace_seconds=0.1, cancel_wait_seconds=0.5)
    task = asyncio.create_task(worker.run())
    try:
        await asyncio.wait_for(started.wait(), 10)
        worker.stop()
        await asyncio.wait_for(task, 10)  # returns although the handler never stopped
        assert worker.abandoned == 1
        row = await _job(pool, job_id)
        assert (row["state"], row["attempts"]) == ("queued", 0)
    finally:
        let_go.set()
        await asyncio.sleep(0.2)  # let the stubborn task end before the pool closes


async def test_notify_wakes_an_idle_worker(pool: asyncpg.Pool, dsn: str) -> None:
    started = asyncio.Event()

    async def note(ctx: JobContext) -> None:
        started.set()

    # Polling only every 30 s, so a prompt start can only come from the NOTIFY.
    async with _worker(
        pool, dsn, {"probe": note}, idle_poll_min_seconds=30, idle_poll_max_seconds=30
    ) as worker:
        await _eventually(lambda: _true(worker.listening and worker._claims >= 1), 10, "an idle worker")
        await asyncio.sleep(0.3)
        await _enqueue(pool)
        await asyncio.wait_for(started.wait(), 15)


async def test_peaks_does_not_wait_behind_a_long_transcription(pool: asyncpg.Pool, dsn: str) -> None:
    """The light lane runs peaks while the heavy lane is busy with a transcription."""
    transcribing = asyncio.Event()
    let_transcribe_finish = asyncio.Event()

    async def transcribe(ctx: JobContext) -> None:
        transcribing.set()
        await asyncio.wait_for(let_transcribe_finish.wait(), 30)

    async def peaks(ctx: JobContext) -> None:
        await asyncio.sleep(0.05)

    handlers: dict[JobKind, Handler] = {"transcribe": transcribe, "peaks": peaks, "probe": peaks}
    lanes = lanes_from_settings(WorkerSettings(), sorted(handlers))
    assert [(lane.name, sorted(lane.kinds), lane.concurrency) for lane in lanes] == [
        ("light", ["peaks", "probe"], 2),
        ("heavy", ["transcribe"], 1),
    ]
    transcribe_id = await _enqueue(pool, "transcribe")
    try:
        async with _worker(pool, dsn, handlers, lanes=lanes) as worker:
            await asyncio.wait_for(transcribing.wait(), 10)
            # Enqueued after the transcription started, with the heavy lane full.
            peaks_id = await _enqueue(pool, "peaks")
            second_transcribe = await _enqueue(pool, "transcribe")
            await _eventually(_state_is(pool, peaks_id, "succeeded"), 10, "the peaks job")
            assert (await _job(pool, transcribe_id))["state"] == "running"
            # The heavy lane stays at its limit of one.
            assert (await _job(pool, second_transcribe))["state"] == "queued"
            assert worker.running == 1
            let_transcribe_finish.set()
            await _eventually(_state_is(pool, second_transcribe, "succeeded"), 10, "the second transcription")
            assert (await _job(pool, transcribe_id))["state"] == "succeeded"
    finally:
        let_transcribe_finish.set()


async def test_single_lane_would_have_blocked_peaks(pool: asyncpg.Pool, dsn: str) -> None:
    """The control for the test above: one lane of one blocks peaks behind transcribe."""
    let_go = asyncio.Event()
    started = asyncio.Event()

    async def transcribe(ctx: JobContext) -> None:
        started.set()
        await asyncio.wait_for(let_go.wait(), 30)

    async def peaks(ctx: JobContext) -> None:
        pass

    await _enqueue(pool, "transcribe")
    try:
        async with _worker(pool, dsn, {"transcribe": transcribe, "peaks": peaks}, concurrency=1):
            await asyncio.wait_for(started.wait(), 10)
            peaks_id = await _enqueue(pool, "peaks")
            await asyncio.sleep(0.5)
            assert (await _job(pool, peaks_id))["state"] == "queued"
            let_go.set()
            await _eventually(_state_is(pool, peaks_id, "succeeded"), 10, "peaks after the transcription")
    finally:
        let_go.set()


def test_lane_settings_and_validation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CUTLINE_WORKER_LIGHT_KINDS", '["peaks"]')
    monkeypatch.setenv("CUTLINE_WORKER_LIGHT_CONCURRENCY", "3")
    monkeypatch.setenv("CUTLINE_WORKER_HEAVY_CONCURRENCY", "2")
    ws = WorkerSettings()
    lanes = lanes_from_settings(ws, ["export", "peaks", "probe", "transcribe"])
    assert [(lane.name, sorted(lane.kinds), lane.concurrency) for lane in lanes] == [
        ("light", ["peaks"], 3),
        ("heavy", ["export", "probe", "transcribe"], 2),
    ]
    # Only light kinds handled: one lane.
    assert [lane.name for lane in lanes_from_settings(ws, ["peaks"])] == ["light"]

    async def noop(ctx: JobContext) -> None:
        pass

    def build(lanes: list[Lane]) -> Worker:
        return Worker(
            None,  # type: ignore[arg-type]  # never touched: the constructor rejects bad lanes first
            settings=Settings(),
            storage=InMemoryStorage(),
            handlers={"probe": noop, "peaks": noop},
            lanes=lanes,
        )

    with pytest.raises(ValueError, match="kinds in no lane"):
        build([Lane("a", frozenset({"probe"}), 1)])
    with pytest.raises(ValueError, match="repeats"):
        build([Lane("a", frozenset({"probe", "peaks"}), 1), Lane("b", frozenset({"peaks"}), 1)])
    with pytest.raises(ValueError, match="no handler"):
        build([Lane("a", frozenset({"probe", "peaks", "export"}), 1)])
    with pytest.raises(ValueError, match="at least 1"):
        build([Lane("a", frozenset({"probe", "peaks"}), 0)])
    assert build([Lane("a", frozenset({"probe"}), 2), Lane("b", frozenset({"peaks"}), 1)]).concurrency == 3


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
    import asyncio, os, pathlib
    from cutline_core.storage import InMemoryStorage
    from cutline_core.queue import assert_held
    from cutline_worker.runner import WorkerSettings, main

    MODE = os.environ["B_MODE"]
    MARKS = pathlib.Path(os.environ["B_MARKS"])

    async def record(ctx):
        await ctx.pool.execute(
            "INSERT INTO b_runs (job_id, worker_id, finished) VALUES ($1, $2, false)",
            ctx.job.id, ctx.worker_id)
        if MODE == "hang" and ctx.job.attempts == 1:
            await asyncio.sleep(3600)
        while MODE == "stuck":
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                pass  # what handlers must not do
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
            await assert_held(conn, ctx.job.id, worker_id=ctx.worker_id)  # fencing
            await conn.execute(
                "UPDATE media SET state = 'ready', duration_ms = 5000 WHERE id = $1", media_id)

    handler = transcribe if MODE == "c10" else record
    ws = WorkerSettings(
        light_concurrency=int(os.environ.get("B_CONCURRENCY", "1")),
        heavy_concurrency=int(os.environ.get("B_CONCURRENCY", "1")),
        lease_seconds=int(os.environ.get("B_LEASE", "60")),
        grace_seconds=float(os.environ.get("B_GRACE", "5")),
        cancel_wait_seconds=1,
        idle_poll_max_seconds=0.2,
    )
    main(
        handlers={"probe": handler, "transcribe": handler},
        storage_factory=lambda s: InMemoryStorage(),
        worker_settings=ws,
    )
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
        for proc in procs:  # kill every child first, then reap them all
            if proc.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGKILL)
        await asyncio.wait_for(asyncio.gather(*(p.wait() for p in procs)), 20)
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
    doomed = await spawn("hang", lease="3")

    async def started() -> bool:
        return bool(await pool.fetchval("SELECT count(*) FROM b_runs WHERE job_id = $1", job_id))

    await _eventually(started, 20, "the first worker to start the job")
    doomed.kill()
    await asyncio.wait_for(doomed.wait(), 10)
    assert (await _job(pool, job_id))["state"] == "running"  # nobody finished it

    await spawn("hang", lease="3")  # attempt 2 doesn't hang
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
    doomed = await spawn("c10", lease="3")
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
    await spawn("c10", lease="3")
    await _eventually(_state_is(pool, job_id, "succeeded"), 20, "the rerun")
    assert await pool.fetchval("SELECT count(*) FROM transcripts WHERE job_id = $1", job_id) == 1
    assert await pool.fetchval("SELECT count(*) FROM words") == 50
    assert await pool.fetchval("SELECT state FROM media WHERE id = $1", media_id) == "ready"


async def test_sigterm_with_a_stuck_handler_exits_and_releases_the_job(
    pool: asyncpg.Pool, spawn: Spawn
) -> None:
    job_id = await _enqueue(pool)
    proc = await spawn("stuck", grace="0.5")

    async def started() -> bool:
        return bool(await pool.fetchval("SELECT count(*) FROM b_runs WHERE job_id = $1", job_id))

    await _eventually(started, 20, "the stuck handler to start")
    proc.send_signal(signal.SIGTERM)
    assert await asyncio.wait_for(proc.wait(), 20) == 0
    row = await _job(pool, job_id)
    assert (row["state"], row["attempts"], row["locked_by"]) == ("queued", 0, None)
