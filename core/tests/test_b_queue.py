"""Track B: the Postgres job queue against real Postgres (C1, C2).

Runs in a throwaway, migrated database so a stray job from another test (or the dev
data) can never be claimed here. Concurrency tests use separate connections, so the
parallelism is real at the database: SKIP LOCKED, ON CONFLICT and the lease fencing
are what keep the results correct, not the asyncio scheduler.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import uuid
from collections import Counter
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from cutline_core import queue
from cutline_core.models import Job, ServerEvent
from cutline_core.models.events import JobEvent
from cutline_core.models.jobs import JobKind
from cutline_core.settings import get_settings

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
        yield url
    finally:
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()


@pytest.fixture
async def pool(dsn: str) -> AsyncIterator[asyncpg.Pool]:
    p = await asyncpg.create_pool(dsn, min_size=1, max_size=20)
    assert p is not None
    await p.execute("TRUNCATE jobs, users CASCADE")
    try:
        yield p
    finally:
        await p.close()


async def _enqueue(pool: asyncpg.Pool, kind: JobKind = "probe", **kw: Any) -> uuid.UUID:
    async with pool.acquire() as conn:
        return await queue.enqueue(conn, kind=kind, payload=kw.pop("payload", {"n": 1}), **kw)


async def _expire_lease(pool: asyncpg.Pool, job_id: uuid.UUID) -> None:
    await pool.execute("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", job_id)


async def _state(pool: asyncpg.Pool, job_id: uuid.UUID) -> asyncpg.Record:
    row = await pool.fetchrow("SELECT * FROM jobs WHERE id = $1", job_id)
    assert row is not None
    return row


async def _user_project(pool: asyncpg.Pool) -> tuple[uuid.UUID, uuid.UUID]:
    user_id = await pool.fetchval(
        "INSERT INTO users (email) VALUES ($1) RETURNING id", f"u{uuid.uuid4().hex[:8]}@example.com"
    )
    project_id = await pool.fetchval(
        "INSERT INTO projects (owner_id, title) VALUES ($1, 'P') RETURNING id", user_id
    )
    return user_id, project_id


# --- enqueue and dedupe (C2) -------------------------------------------------------------


async def test_enqueue_inserts_a_queued_job(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool, "transcribe", payload={"media_id": "m1", "nested": [1, 2]})
    row = await _state(pool, job_id)
    assert (row["kind"], row["state"], row["attempts"], row["max_attempts"]) == ("transcribe", "queued", 0, 5)
    assert json.loads(row["payload"]) == {"media_id": "m1", "nested": [1, 2]}
    assert row["finished_at"] is None and row["lease_until"] is None


async def test_enqueue_dedupe_returns_existing_id(pool: asyncpg.Pool) -> None:
    a = await _enqueue(pool, dedupe_key="probe:m1")
    b = await _enqueue(pool, dedupe_key="probe:m1", payload={"different": True})
    c = await _enqueue(pool, dedupe_key="probe:m2")
    assert a == b != c
    assert await pool.fetchval("SELECT count(*) FROM jobs") == 2
    # Without a dedupe key every enqueue is a new job.
    await _enqueue(pool)
    await _enqueue(pool)
    assert await pool.fetchval("SELECT count(*) FROM jobs") == 4


async def test_enqueue_dedupe_concurrent_gives_one_row(pool: asyncpg.Pool) -> None:
    conns = [await pool.acquire() for _ in range(16)]
    try:
        start = asyncio.Event()

        async def one(conn: queue.Conn) -> uuid.UUID:
            await start.wait()
            async with conn.transaction():
                job_id = await queue.enqueue(conn, kind="probe", payload={}, dedupe_key="race")
                await asyncio.sleep(0.01)  # hold the transaction so the others really conflict
                return job_id

        tasks = [asyncio.create_task(one(c)) for c in conns]
        start.set()
        ids = await asyncio.gather(*tasks)
    finally:
        for c in conns:
            await pool.release(c)
    assert len(set(ids)) == 1
    assert await pool.fetchval("SELECT count(*) FROM jobs WHERE dedupe_key = 'race'") == 1


async def test_enqueue_runs_inside_the_callers_transaction(pool: asyncpg.Pool) -> None:
    async with pool.acquire() as conn:
        with pytest.raises(RuntimeError):
            async with conn.transaction():
                await queue.enqueue(conn, kind="probe", payload={}, dedupe_key="rolled-back")
                raise RuntimeError("caller aborts")
        assert await conn.fetchval("SELECT count(*) FROM jobs") == 0
        # The key is free again after the rollback.
        job_id = await queue.enqueue(conn, kind="probe", payload={}, dedupe_key="rolled-back")
    assert (await _state(pool, job_id))["state"] == "queued"


async def test_enqueue_dedupe_waits_for_an_uncommitted_winner_that_rolls_back(pool: asyncpg.Pool) -> None:
    async with pool.acquire() as winner, pool.acquire() as loser:
        tx = winner.transaction()
        await tx.start()
        await queue.enqueue(winner, kind="probe", payload={}, dedupe_key="k")
        pending = asyncio.create_task(queue.enqueue(loser, kind="probe", payload={}, dedupe_key="k"))
        await asyncio.sleep(0.2)
        assert not pending.done()  # blocked on the winner's uncommitted row
        await tx.rollback()
        loser_id = await asyncio.wait_for(pending, 5)
    assert await pool.fetchval("SELECT id FROM jobs WHERE dedupe_key = 'k'") == loser_id


# --- claim -----------------------------------------------------------------------------


async def test_claim_respects_kinds_and_run_after(pool: asyncpg.Pool) -> None:
    later = datetime.now(UTC) + timedelta(hours=1)
    await _enqueue(pool, "export")
    await _enqueue(pool, "probe", run_after=later)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w", kinds=["probe", "transcribe"]) is None
        assert await queue.claim(conn, worker_id="w", kinds=[]) is None
        job = await queue.claim(conn, worker_id="w", kinds=["export"])
    assert job is not None and job.kind == "export"


async def test_claim_sets_lease_and_increments_attempts(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool, payload={"media_id": "x"}, max_attempts=3)
    async with pool.acquire() as conn:
        job = await queue.claim(conn, worker_id="w1", kinds=["probe"], lease_seconds=30)
        assert job is not None
        assert (job.id, job.attempts, job.max_attempts) == (job_id, 1, 3)
        assert dict(job.payload) == {"media_id": "x"}
        # Running with a live lease: nobody else can claim it.
        assert await queue.claim(conn, worker_id="w2", kinds=["probe"]) is None
    row = await _state(pool, job_id)
    assert (row["state"], row["locked_by"], row["attempts"]) == ("running", "w1", 1)
    lease = (row["lease_until"] - row["heartbeat_at"]).total_seconds()
    assert 29 <= lease <= 31


async def test_claim_order_is_oldest_run_after_first(pool: asyncpg.Pool) -> None:
    now = datetime.now(UTC)
    newer = await _enqueue(pool, run_after=now - timedelta(seconds=1))
    older = await _enqueue(pool, run_after=now - timedelta(seconds=10))
    async with pool.acquire() as conn:
        first = await queue.claim(conn, worker_id="w", kinds=["probe"])
        second = await queue.claim(conn, worker_id="w", kinds=["probe"])
    assert first is not None and second is not None
    assert (first.id, second.id) == (older, newer)


async def test_expired_lease_is_reclaimed_and_old_worker_is_fenced(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="old", kinds=["probe"]) is not None
        await _expire_lease(pool, job_id)
        job = await queue.claim(conn, worker_id="new", kinds=["probe"])
        assert job is not None and job.id == job_id and job.attempts == 2

        # The worker that lost the lease can't heartbeat, complete or fail the job.
        assert await queue.heartbeat(conn, job_id, worker_id="old") is False
        assert await queue.complete(conn, job_id, worker_id="old") is False
        await queue.fail(conn, job_id, worker_id="old", error="late", permanent=True)
        row = await _state(pool, job_id)
        assert (row["state"], row["locked_by"], row["last_error"]) == ("running", "new", None)

        assert await queue.complete(conn, job_id, worker_id="new") is True
        # Completing twice is a no-op that reports False.
        assert await queue.complete(conn, job_id, worker_id="new") is False
    row = await _state(pool, job_id)
    assert row["state"] == "succeeded" and row["finished_at"] is not None and row["lease_until"] is None


async def test_real_lease_expiry_without_touching_the_clock(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="a", kinds=["probe"], lease_seconds=1) is not None
        assert await queue.claim(conn, worker_id="b", kinds=["probe"], lease_seconds=1) is None
        await asyncio.sleep(1.5)  # DB clock; generous so a slow machine can't flake
        job = await queue.claim(conn, worker_id="b", kinds=["probe"], lease_seconds=1)
    assert job is not None and job.id == job_id


async def test_heartbeat_extends_the_lease(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w", kinds=["probe"], lease_seconds=5) is not None
        before = (await _state(pool, job_id))["lease_until"]
        assert await queue.heartbeat(conn, job_id, worker_id="w", lease_seconds=120) is True
        after = (await _state(pool, job_id))["lease_until"]
        assert after - before > timedelta(seconds=100)
        assert await queue.heartbeat(conn, uuid.uuid4(), worker_id="w") is False


async def test_exhausted_expired_job_is_dead_lettered_not_claimed(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool, max_attempts=2)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w1", kinds=["probe"]) is not None
        await _expire_lease(pool, job_id)
        assert await queue.claim(conn, worker_id="w2", kinds=["probe"]) is not None  # attempt 2 of 2
        await _expire_lease(pool, job_id)
        assert await queue.claim(conn, worker_id="w3", kinds=["probe"]) is None
    row = await _state(pool, job_id)
    assert (row["state"], row["attempts"]) == ("dead", 2)
    assert row["finished_at"] is not None and row["lease_until"] is None
    assert "lease expired on the final attempt" in row["last_error"]


# --- fail, backoff, dead letter ---------------------------------------------------------


def test_backoff_formula() -> None:
    # Low jitter halves the delay, high jitter keeps it whole; doubling per attempt; capped.
    assert queue._backoff_seconds(1, 0.0) == 1.0
    assert queue._backoff_seconds(1, 1.0) == 2.0
    assert queue._backoff_seconds(2, 1.0) == 4.0
    assert queue._backoff_seconds(4, 1.0) == 16.0
    assert queue._backoff_seconds(30, 1.0) == 300.0
    assert queue._backoff_seconds(10_000, 0.0) == 150.0
    samples = {queue._backoff_seconds(3) for _ in range(200)}
    assert all(4.0 <= s <= 8.0 for s in samples) and len(samples) > 1


async def test_fail_retries_with_backoff_then_dead_letters(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool, max_attempts=3)
    async with pool.acquire() as conn:
        for attempt, (low, high) in enumerate([(1.0, 2.0), (2.0, 4.0)], start=1):
            job = await queue.claim(conn, worker_id=f"w{attempt}", kinds=["probe"])
            assert job is not None and job.attempts == attempt
            await queue.fail(conn, job_id, worker_id=f"w{attempt}", error=f"boom {attempt}")
            row = await _state(pool, job_id)
            assert (row["state"], row["attempts"]) == ("queued", attempt)
            assert row["last_error"] == f"boom {attempt}"
            assert row["lease_until"] is None and row["locked_by"] is None and row["finished_at"] is None
            delay = (row["run_after"] - row["updated_at"]).total_seconds()
            assert low - 0.01 <= delay <= high + 0.01, delay
            # Not runnable until the backoff has passed.
            assert await queue.claim(conn, worker_id="early", kinds=["probe"]) is None
            await pool.execute("UPDATE jobs SET run_after = now() WHERE id = $1", job_id)

        job = await queue.claim(conn, worker_id="w3", kinds=["probe"])
        assert job is not None and job.attempts == 3
        await queue.fail(conn, job_id, worker_id="w3", error="boom 3")
    row = await _state(pool, job_id)
    assert (row["state"], row["attempts"], row["last_error"]) == ("dead", 3, "boom 3")
    assert row["finished_at"] is not None and row["lease_until"] is None


async def test_real_backoff_wait_then_retry(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is not None
        await queue.fail(conn, job_id, worker_id="w", error="transient")
        assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is None
        await asyncio.sleep(2.5)  # the first backoff is at most 2 s
        job = await queue.claim(conn, worker_id="w", kinds=["probe"])
    assert job is not None and job.attempts == 2


async def test_permanent_failure_goes_straight_to_dead(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool, max_attempts=5)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is not None
        await queue.fail(conn, job_id, worker_id="w", error="not media", permanent=True)
    row = await _state(pool, job_id)
    assert (row["state"], row["attempts"], row["last_error"]) == ("dead", 1, "not media")


async def test_last_error_is_truncated_and_nul_safe(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is not None
        await queue.fail(conn, job_id, worker_id="w", error="x\x00\ud800" + "é" * 50_000)
    err = (await _state(pool, job_id))["last_error"]
    assert len(err) == queue._MAX_ERROR_CHARS
    assert err.endswith("[truncated]") and "\x00" not in err
    assert err.startswith("x\ufffd?")  # NUL and the lone surrogate are replaced


# --- C1: many jobs, many workers ---------------------------------------------------------


async def test_c1_300_jobs_8_workers_each_runs_exactly_once(pool: asyncpg.Pool, dsn: str) -> None:
    async with pool.acquire() as conn:
        async with conn.transaction():
            expected = {
                await queue.enqueue(conn, kind="probe", payload={"i": i}, dedupe_key=f"c1:{i}")
                for i in range(300)
            }
    runs: Counter[uuid.UUID] = Counter()
    running: set[uuid.UUID] = set()
    overlap: list[uuid.UUID] = []

    async def worker(n: int) -> int:
        done = 0
        conn = await asyncpg.connect(dsn)  # each worker has its own connection
        try:
            while True:
                job = await queue.claim(conn, worker_id=f"w{n}", kinds=["probe"])
                if job is None:
                    return done
                if job.id in running:
                    overlap.append(job.id)
                running.add(job.id)
                runs[job.id] += 1
                await asyncio.sleep(0)  # let the other workers interleave
                running.discard(job.id)
                assert await queue.complete(conn, job.id, worker_id=f"w{n}")
                done += 1
        finally:
            await conn.close()

    per_worker = await asyncio.gather(*(worker(n) for n in range(8)))
    assert sum(per_worker) == 300
    assert sum(1 for n in per_worker if n > 0) > 1  # the work really was shared
    assert overlap == []
    assert set(runs) == expected and set(runs.values()) == {1}
    rows = await pool.fetch("SELECT state, count(*) AS n FROM jobs GROUP BY state")
    counts = {r["state"]: r["n"] for r in rows}
    assert counts == {"succeeded": 300}


async def test_c1_race_over_expired_leases(pool: asyncpg.Pool, dsn: str) -> None:
    """16 connections race over expired, final-attempt and queued jobs at once."""
    expired = [await _enqueue(pool, max_attempts=3) for _ in range(40)]
    final = [await _enqueue(pool, max_attempts=1) for _ in range(20)]
    queued = {await _enqueue(pool) for _ in range(40)}
    await pool.execute(
        """
        UPDATE jobs SET state = 'running', attempts = 1, locked_by = 'dead-worker',
                        lease_until = now() - interval '1 second', heartbeat_at = now()
        WHERE id = ANY($1::uuid[])
        """,
        expired + final,
    )
    claims: Counter[uuid.UUID] = Counter()
    start = asyncio.Event()

    async def worker(n: int) -> None:
        conn = await asyncpg.connect(dsn)
        try:
            await start.wait()
            while (job := await queue.claim(conn, worker_id=f"w{n}", kinds=["probe"])) is not None:
                claims[job.id] += 1
                assert await queue.complete(conn, job.id, worker_id=f"w{n}")
        finally:
            await conn.close()

    tasks = [asyncio.create_task(worker(n)) for n in range(16)]
    start.set()
    await asyncio.gather(*tasks)

    assert set(claims) == set(expired) | queued and set(claims.values()) == {1}
    rows = await pool.fetch("SELECT id, state, attempts FROM jobs")
    by_id = {r["id"]: r for r in rows}
    assert all(by_id[j]["state"] == "succeeded" and by_id[j]["attempts"] == 2 for j in expired)
    assert all(by_id[j]["state"] == "dead" and by_id[j]["attempts"] == 1 for j in final)
    assert all(by_id[j]["state"] == "succeeded" and by_id[j]["attempts"] == 1 for j in queued)


# --- fencing helpers ---------------------------------------------------------------------


async def test_assert_held_raises_after_the_job_is_reclaimed(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="old", kinds=["probe"]) is not None
        await queue.assert_held(conn, job_id, worker_id="old")
        await _expire_lease(pool, job_id)
        assert await queue.claim(conn, worker_id="new", kinds=["probe"]) is not None
        with pytest.raises(queue.LeaseLostError):
            await queue.assert_held(conn, job_id, worker_id="old")
        await queue.assert_held(conn, job_id, worker_id="new")


async def test_assert_held_blocks_a_reclaim_until_the_commit(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as holder, pool.acquire() as other:
        assert await queue.claim(holder, worker_id="w", kinds=["probe"]) is not None
        await _expire_lease(pool, job_id)
        async with holder.transaction():
            await queue.assert_held(holder, job_id, worker_id="w")
            # Expired, but locked by the committing handler: SKIP LOCKED passes it by.
            assert await queue.claim(other, worker_id="thief", kinds=["probe"]) is None
            assert await queue.complete(holder, job_id, worker_id="w")
    assert (await _state(pool, job_id))["state"] == "succeeded"


async def test_release_hands_the_job_back_without_using_an_attempt(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is not None
        assert await queue.release(conn, job_id, worker_id="other") is False
        assert await queue.release(conn, job_id, worker_id="w") is True
        row = await _state(pool, job_id)
        assert (row["state"], row["attempts"], row["locked_by"], row["lease_until"]) == (
            "queued",
            0,
            None,
            None,
        )
        job = await queue.claim(conn, worker_id="w2", kinds=["probe"])  # due at once
        assert job is not None and job.attempts == 1
        assert await queue.release(conn, job_id, worker_id="w") is False  # fenced


async def test_complete_rolls_back_inside_a_failed_caller_transaction(pool: asyncpg.Pool) -> None:
    job_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is not None
        with pytest.raises(RuntimeError):
            async with conn.transaction():
                assert await queue.complete(conn, job_id, worker_id="w")
                raise RuntimeError("the handler's own write failed")
    assert (await _state(pool, job_id))["state"] == "running"


# --- events ------------------------------------------------------------------------------


async def _listen(dsn: str) -> tuple[asyncpg.Connection, asyncio.Queue[str]]:
    received: asyncio.Queue[str] = asyncio.Queue()
    conn = await asyncpg.connect(dsn)
    await conn.add_listener(queue.EVENTS_CHANNEL, lambda *args: received.put_nowait(args[3]))
    return conn, received


def _job_event(job_id: uuid.UUID, last_error: str | None = None) -> ServerEvent:
    now = datetime.now(UTC)
    job = Job(
        id=job_id,
        kind="probe",
        state="queued",
        attempts=0,
        max_attempts=5,
        last_error=last_error,
        created_at=now,
        updated_at=now,
    )
    return ServerEvent(JobEvent(type="job", job=job))


async def test_publish_event_delivers_on_commit_only(pool: asyncpg.Pool, dsn: str) -> None:
    listener, received = await _listen(dsn)
    try:
        user_id, job_id = uuid.uuid4(), uuid.uuid4()
        async with pool.acquire() as conn:
            tx = conn.transaction()
            await tx.start()
            await queue.publish_event(conn, user_id, _job_event(job_id))
            await asyncio.sleep(0.2)
            assert received.empty()
            await tx.commit()
        msg = json.loads(await asyncio.wait_for(received.get(), 5))
        assert msg["user_id"] == str(user_id)
        assert msg["event"]["type"] == "job" and msg["event"]["job"]["id"] == str(job_id)

        async with pool.acquire() as conn:
            with pytest.raises(RuntimeError):
                async with conn.transaction():
                    await queue.publish_event(conn, user_id, _job_event(job_id))
                    raise RuntimeError("rollback")
        await asyncio.sleep(0.2)
        assert received.empty()
    finally:
        await listener.close()


async def test_publish_event_rejects_oversized_payload(pool: asyncpg.Pool) -> None:
    async with pool.acquire() as conn:
        with pytest.raises(queue.EventTooLargeError, match=r"at most 7999"):
            await queue.publish_event(conn, uuid.uuid4(), _job_event(uuid.uuid4(), "é" * 5000))


async def test_state_changes_notify_the_project_owner(pool: asyncpg.Pool, dsn: str) -> None:
    user_id, project_id = await _user_project(pool)
    listener, received = await _listen(dsn)
    try:
        job_id = await _enqueue(pool, project_id=project_id)
        async with pool.acquire() as conn:
            assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is not None
            await queue.fail(conn, job_id, worker_id="w", error="é" * 3000)
            await pool.execute("UPDATE jobs SET run_after = now() WHERE id = $1", job_id)
            assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is not None
            assert await queue.complete(conn, job_id, worker_id="w")
        states = []
        for _ in range(5):
            msg = json.loads(await asyncio.wait_for(received.get(), 5))
            assert msg["user_id"] == str(user_id)
            assert msg["event"]["job"]["id"] == str(job_id)
            states.append(msg["event"]["job"]["state"])
            if msg["event"]["job"]["last_error"]:
                assert len(msg["event"]["job"]["last_error"]) <= queue._EVENT_ERROR_CHARS
        assert states == ["queued", "running", "queued", "running", "succeeded"]

        # A job with no project has no owner, so it sends no event.
        await _enqueue(pool)
        await asyncio.sleep(0.2)
        assert received.empty()
    finally:
        await listener.close()


# --- job status lookup (C8) --------------------------------------------------------------


async def test_get_job_for_owner_checks_the_project_owner(pool: asyncpg.Pool) -> None:
    owner, project_id = await _user_project(pool)
    stranger, _ = await _user_project(pool)
    job_id = await _enqueue(pool, project_id=project_id)
    orphan_id = await _enqueue(pool)
    async with pool.acquire() as conn:
        job = await queue.get_job_for_owner(conn, job_id, owner_id=owner)
        assert job is not None and (job.id, job.state, job.project_id) == (job_id, "queued", project_id)
        assert await queue.get_job_for_owner(conn, job_id, owner_id=stranger) is None
        assert await queue.get_job_for_owner(conn, orphan_id, owner_id=owner) is None
        assert await queue.get_job_for_owner(conn, uuid.uuid4(), owner_id=owner) is None
