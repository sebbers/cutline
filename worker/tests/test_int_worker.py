"""Integration: the real worker process and the real handlers against the real queue.

Covers what crosses tracks: the default S3 storage factory (Track A's S3Storage, used by
Track B's runner), and failures that reach a job's last attempt.

Runs in a throwaway, migrated database so a real worker never claims jobs that other
test modules leave behind.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import signal
import subprocess
import sys
import textwrap
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from cutline_core import queue
from cutline_core.models.jobs import Job
from cutline_core.queries import media_worker
from cutline_core.queue import JobContext
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage, ObjectInfo
from cutline_worker import transcribe as transcribe_module
from cutline_worker.handlers import HANDLERS, fail_stuck_media, on_dead, revert_stale_completions
from cutline_worker.probe import PROBE_FAILED_MESSAGE
from cutline_worker.runner import Worker, WorkerSettings, s3_storage, serve
from cutline_worker.transcribe import FAILED_MESSAGE as TRANSCRIBE_FAILED_MESSAGE
from cutline_worker.transcribe import ChunkTranscript, RawWord, make_transcribe_handler

pytestmark = pytest.mark.db

ALEMBIC_INI = Path(__file__).resolve().parents[2] / "api" / "alembic.ini"
# Nothing listens on the discard port, so every S3 call is refused at once.
DEAD_S3 = "http://127.0.0.1:9"


def _with_database(url: str, name: str) -> str:
    return urlunsplit(urlsplit(url)._replace(path=f"/{name}"))


@pytest.fixture(scope="module")
async def dsn() -> AsyncIterator[str]:
    base = get_settings().database_url
    name = f"cutline_inttest_{uuid.uuid4().hex[:12]}"
    admin = await asyncpg.connect(_with_database(base, "postgres"))
    try:
        await admin.execute(f'CREATE DATABASE "{name}"')
        url = _with_database(base, name)
        proc = await asyncio.to_thread(
            subprocess.run,
            [
                sys.executable,
                "-m",
                "alembic",
                "-c",
                str(ALEMBIC_INI),
                "-x",
                f"dburl={url}",
                "upgrade",
                "head",
            ],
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
    p = await asyncpg.create_pool(dsn, min_size=1, max_size=10)
    assert p is not None
    await p.execute("TRUNCATE jobs, users CASCADE")
    try:
        yield p
    finally:
        await p.close()


async def eventually(check: Callable[[], Awaitable[bool]], within: float, what: str) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + within
    while not await check():
        if loop.time() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        await asyncio.sleep(0.05)


async def uploaded_media(
    pool: asyncpg.Pool, state: str = "uploaded"
) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID]:
    """(user_id, project_id, media_id) for a media row in `state`."""
    user_id = await pool.fetchval(
        "INSERT INTO users (email) VALUES ($1) RETURNING id", f"u-{uuid.uuid4().hex[:10]}@example.com"
    )
    project_id = await pool.fetchval(
        "INSERT INTO projects (owner_id, title) VALUES ($1, 'P') RETURNING id", user_id
    )
    media_id = await pool.fetchval(
        """INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes,
                              duration_ms)
           VALUES ($1, $2, $3, 'talk.m4a', 'audio/mp4', 1000,
                   CASE WHEN $2 IN ('uploaded', 'probing') THEN NULL ELSE 9000 END) RETURNING id""",
        project_id,
        state,
        f"media/{project_id}/{uuid.uuid4()}",
    )
    return user_id, project_id, media_id


# --- the default storage factory ---------------------------------------------------------


async def test_python_m_cutline_worker_starts_with_an_unreachable_bucket(dsn: str, tmp_path: Path) -> None:
    log_path = tmp_path / "worker.log"
    env = {
        **os.environ,
        "CUTLINE_DATABASE_URL": dsn,
        "CUTLINE_S3_ENDPOINT_URL": DEAD_S3,
        "CUTLINE_WORKER_IDLE_POLL_MAX_SECONDS": "0.2",
    }
    with log_path.open("wb") as out:
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "cutline_worker",
            env=env,
            stdout=out,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    try:

        async def running() -> bool:
            if proc.returncode is not None:
                raise AssertionError(f"worker exited early:\n{log_path.read_text()}")
            # The default lanes: probe and peaks never wait behind a transcription.
            return "light lane peaks,probe x2; heavy lane export,transcribe x1" in log_path.read_text()

        await eventually(running, 30, "the worker to start")
        proc.send_signal(signal.SIGTERM)
        assert await asyncio.wait_for(proc.wait(), 20) == 0
    finally:
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            await proc.wait()
    text = log_path.read_text()
    assert "not contacted until a job needs it" in text, text
    assert "Traceback" not in text, text


async def test_a_job_that_needs_the_unreachable_bucket_fails_and_the_worker_keeps_going(
    pool: asyncpg.Pool, dsn: str
) -> None:
    settings = Settings(
        database_url=dsn, s3_endpoint_url=DEAD_S3, s3_connect_timeout_s=0.5, s3_max_attempts=1
    )
    _, project_id, media_id = await uploaded_media(pool)
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn, kind="probe", payload={"media_id": str(media_id)}, project_id=project_id, max_attempts=2
        )
    worker = Worker(
        pool,
        settings=settings,
        storage=s3_storage(settings),
        handlers=HANDLERS,
        dsn=dsn,
        idle_poll_max_seconds=0.1,
    )
    task = asyncio.create_task(worker.run())
    try:

        async def retried() -> bool:
            row = await pool.fetchrow("SELECT state, attempts, last_error FROM jobs WHERE id = $1", job_id)
            return row is not None and row["attempts"] == 1 and row["state"] == "queued"

        await eventually(retried, 15, "the first attempt to fail")
        last_error = await pool.fetchval("SELECT last_error FROM jobs WHERE id = $1", job_id)
        assert "EndpointConnectionError" in last_error or "Could not connect" in last_error, last_error
        assert not task.done()  # the loop survived the storage error
    finally:
        worker.stop()
        await asyncio.wait_for(task, 15)


# --- C10 liveness: a dead probe/transcribe job fails its media ---------------------------


class Listener:
    """A LISTEN on the events channel, collecting (user_id, event) pairs."""

    def __init__(self) -> None:
        self.events: list[tuple[str, dict[str, Any]]] = []
        self.conn: asyncpg.Connection | None = None

    async def start(self, dsn: str) -> None:
        self.conn = await asyncpg.connect(dsn)

        def on_notify(_c: object, _pid: int, _ch: str, payload: object) -> None:
            body = json.loads(str(payload))
            self.events.append((body["user_id"], body["event"]))

        await self.conn.add_listener(queue.EVENTS_CHANNEL, on_notify)

    def media_states(self, media_id: uuid.UUID) -> list[str]:
        return [
            e["media"]["state"]
            for _, e in self.events
            if e["type"] == "media" and e["media"]["id"] == str(media_id)
        ]

    async def close(self) -> None:
        if self.conn is not None:
            await self.conn.close()


@pytest.fixture
async def listener(dsn: str) -> AsyncIterator[Listener]:
    lst = Listener()
    await lst.start(dsn)
    try:
        yield lst
    finally:
        await lst.close()


class BrokenStorage(InMemoryStorage):
    """Every read fails with a retryable error, as a bucket outage would."""

    async def head(self, key: str) -> ObjectInfo | None:
        raise ConnectionError("bucket unreachable")


def media_worker_for(pool: asyncpg.Pool, dsn: str, storage: InMemoryStorage, **kw: Any) -> Worker:
    return Worker(
        pool,
        settings=Settings(database_url=dsn),
        storage=storage,
        handlers=HANDLERS,
        dsn=dsn,
        idle_poll_max_seconds=0.1,
        on_dead=on_dead,
        **kw,
    )


@asynccontextmanager
async def running(worker: Worker) -> AsyncIterator[Worker]:
    task = asyncio.create_task(worker.run())
    try:
        yield worker
    finally:
        worker.stop()
        await asyncio.wait_for(task, 15)


async def media_row(pool: asyncpg.Pool, media_id: uuid.UUID) -> asyncpg.Record:
    row = await pool.fetchrow("SELECT state, error FROM media WHERE id = $1", media_id)
    assert row is not None
    return row


async def test_fail_on_the_last_attempt_fails_the_media(
    pool: asyncpg.Pool, dsn: str, listener: Listener
) -> None:
    user_id, project_id, media_id = await uploaded_media(pool)
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn,
            kind="probe",
            payload={"media_id": str(media_id)},
            project_id=project_id,
            dedupe_key=f"probe:{media_id}",
            max_attempts=1,
        )
    async with running(media_worker_for(pool, dsn, BrokenStorage())):

        async def dead() -> bool:
            return bool(await pool.fetchval("SELECT state = 'dead' FROM jobs WHERE id = $1", job_id))

        await eventually(dead, 15, "the probe job to die")
    row = await media_row(pool, media_id)
    assert (row["state"], row["error"]) == ("failed", PROBE_FAILED_MESSAGE)

    async def event() -> bool:
        return "failed" in listener.media_states(media_id)

    await eventually(event, 5, "the failed MediaEvent")
    assert listener.media_states(media_id) == ["probing", "failed"]
    assert {u for u, e in listener.events if e["type"] == "media"} == {str(user_id)}


async def test_the_hook_runs_inside_the_dead_letter_transaction(pool: asyncpg.Pool) -> None:
    """Roll back the transaction fail() ran in, and the media is not failed either."""
    _, project_id, media_id = await uploaded_media(pool, "transcribing")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn,
            kind="transcribe",
            payload={"media_id": str(media_id)},
            project_id=project_id,
            max_attempts=1,
        )
        claimed = await queue.claim(conn, worker_id="w", kinds=["transcribe"])
        assert claimed is not None and claimed.id == job_id
        tx = conn.transaction()
        await tx.start()
        await queue.fail(conn, job_id, worker_id="w", error="boom", on_dead=on_dead)
        assert (await conn.fetchval("SELECT state FROM media WHERE id = $1", media_id)) == "failed"
        await tx.rollback()
    assert (await media_row(pool, media_id))["state"] == "transcribing"
    assert await pool.fetchval("SELECT state FROM jobs WHERE id = $1", job_id) == "running"


CRASH_SCRIPT = textwrap.dedent(
    """
    import asyncio, os, pathlib
    from cutline_core.storage import InMemoryStorage
    from cutline_worker.runner import WorkerSettings, main

    async def transcribe(ctx):
        pathlib.Path(os.environ["MARK"]).touch()
        await asyncio.sleep(3600)  # SIGKILLed here, mid-transcription

    main(
        handlers={"transcribe": transcribe},
        storage_factory=lambda s: InMemoryStorage(),
        worker_settings=WorkerSettings(lease_seconds=2, idle_poll_max_seconds=0.2),
    )
    """
)


async def test_a_crash_on_the_last_attempt_fails_the_media(
    pool: asyncpg.Pool, dsn: str, tmp_path: Path, listener: Listener
) -> None:
    _, project_id, media_id = await uploaded_media(pool, "transcribing")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn,
            kind="transcribe",
            payload={"media_id": str(media_id)},
            project_id=project_id,
            dedupe_key=f"transcribe:{media_id}",
            max_attempts=1,
        )
    mark = tmp_path / "started"
    log_path = tmp_path / "doomed.log"
    with log_path.open("wb") as out:
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-c",
            CRASH_SCRIPT,
            env={**os.environ, "CUTLINE_DATABASE_URL": dsn, "MARK": str(mark)},
            stdout=out,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    try:

        async def started() -> bool:
            return mark.exists()

        await eventually(started, 30, "the doomed worker to start transcribing")
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        await asyncio.wait_for(proc.wait(), 10)
    assert await pool.fetchval("SELECT state FROM jobs WHERE id = $1", job_id) == "running"
    assert (await media_row(pool, media_id))["state"] == "transcribing"

    # Another worker's claim sweep dead-letters the expired final attempt, and its
    # on_dead hook fails the media in that transaction.
    async with running(media_worker_for(pool, dsn, InMemoryStorage())):

        async def dead() -> bool:
            return bool(await pool.fetchval("SELECT state = 'dead' FROM jobs WHERE id = $1", job_id))

        await eventually(dead, 15, "the claim sweep to dead-letter the job")
    row = await media_row(pool, media_id)
    assert (row["state"], row["error"]) == ("failed", TRANSCRIBE_FAILED_MESSAGE)
    assert await pool.fetchval("SELECT count(*) FROM transcripts WHERE media_id = $1", media_id) == 0

    async def event() -> bool:
        return "failed" in listener.media_states(media_id)

    await eventually(event, 5, "the failed MediaEvent")


async def test_a_dead_peaks_job_never_fails_the_media(pool: asyncpg.Pool) -> None:
    _, project_id, media_id = await uploaded_media(pool, "transcribing")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn, kind="peaks", payload={"media_id": str(media_id)}, project_id=project_id, max_attempts=1
        )
        assert await queue.claim(conn, worker_id="w", kinds=["peaks"]) is not None
        await queue.fail(conn, job_id, worker_id="w", error="ffmpeg broke", on_dead=on_dead)
    assert await pool.fetchval("SELECT state FROM jobs WHERE id = $1", job_id) == "dead"
    assert (await media_row(pool, media_id))["state"] == "transcribing"


async def test_a_dead_probe_job_leaves_media_that_got_past_probing(pool: asyncpg.Pool) -> None:
    _, project_id, media_id = await uploaded_media(pool, "transcribing")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn, kind="probe", payload={"media_id": str(media_id)}, project_id=project_id, max_attempts=1
        )
        assert await queue.claim(conn, worker_id="w", kinds=["probe"]) is not None
        await queue.fail(conn, job_id, worker_id="w", error="late failure", on_dead=on_dead)
    assert (await media_row(pool, media_id))["state"] == "transcribing"


async def test_a_hook_that_raises_does_not_block_the_queue(pool: asyncpg.Pool) -> None:
    async def broken(conn: queue.Conn, job: Job) -> None:
        await conn.execute("UPDATE media SET state = 'failed'")  # rolled back with the savepoint
        raise RuntimeError("hook bug")

    _, project_id, media_id = await uploaded_media(pool, "transcribing")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn,
            kind="transcribe",
            payload={"media_id": str(media_id)},
            project_id=project_id,
            max_attempts=1,
        )
        assert await queue.claim(conn, worker_id="w", kinds=["transcribe"], lease_seconds=1) is not None
    await pool.execute("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", job_id)
    async with pool.acquire() as conn:
        await queue.enqueue(conn, kind="probe", payload={}, project_id=project_id)
        # The sweep dead-letters the expired job even though its hook fails, and the claim
        # that follows still works.
        claimed = await queue.claim(conn, worker_id="w2", kinds=["probe"], on_dead=broken)
    assert claimed is not None and claimed.kind == "probe"
    assert await pool.fetchval("SELECT state FROM jobs WHERE id = $1", job_id) == "dead"
    assert (await media_row(pool, media_id))["state"] == "transcribing"


# --- the periodic backstop --------------------------------------------------------------


async def test_backstop_fails_media_whose_job_is_dead_or_missing(
    pool: asyncpg.Pool, dsn: str, listener: Listener
) -> None:
    _, _, no_job = await uploaded_media(pool, "transcribing")  # its job vanished
    _, p2, dead_job = await uploaded_media(pool, "probing")
    _, p3, live_job = await uploaded_media(pool, "transcribing")
    _, _, ready = await uploaded_media(pool, "ready")
    async with pool.acquire() as conn:
        dead_id = await queue.enqueue(
            conn,
            kind="probe",
            payload={"media_id": str(dead_job)},
            project_id=p2,
            dedupe_key=f"probe:{dead_job}",
        )
        await queue.enqueue(
            conn,
            kind="transcribe",
            payload={"media_id": str(live_job)},
            project_id=p3,
            dedupe_key=f"transcribe:{live_job}",
        )
    # Dead without going through the hook (as if the hook had failed).
    await pool.execute("UPDATE jobs SET state = 'dead', finished_at = now() WHERE id = $1", dead_id)

    worker = Worker(
        pool,
        settings=Settings(database_url=dsn),
        storage=InMemoryStorage(),
        handlers={"export": _never},  # claims nothing these media need
        dsn=dsn,
        idle_poll_max_seconds=0.1,
        maintenance=fail_stuck_media,
        maintenance_interval_seconds=0.1,
    )
    async with running(worker):

        async def both_failed() -> bool:
            states = await pool.fetch(
                "SELECT state FROM media WHERE id = ANY($1::uuid[])", [no_job, dead_job]
            )
            return [r["state"] for r in states] == ["failed", "failed"]

        await eventually(both_failed, 10, "the backstop")
    assert (await media_row(pool, no_job))["error"] == TRANSCRIBE_FAILED_MESSAGE
    assert (await media_row(pool, dead_job))["error"] == PROBE_FAILED_MESSAGE
    assert (await media_row(pool, live_job))["state"] == "transcribing"
    assert (await media_row(pool, ready))["state"] == "ready"
    assert await fail_stuck_media(pool) == 0  # nothing left, and idempotent

    async def events() -> bool:
        return listener.media_states(no_job) == ["failed"] and listener.media_states(dead_job) == ["failed"]

    await eventually(events, 5, "MediaEvents for both")


async def _never(ctx: JobContext) -> None:
    raise AssertionError("no export job is enqueued in this test")


# --- progress -----------------------------------------------------------------------------


async def test_set_progress_is_fenced_throttled_published_and_reset_on_claim(
    pool: asyncpg.Pool, listener: Listener
) -> None:
    user_id, project_id, media_id = await uploaded_media(pool, "transcribing")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn, kind="transcribe", payload={"media_id": str(media_id)}, project_id=project_id
        )
        assert await queue.claim(conn, worker_id="w1", kinds=["transcribe"]) is not None
        assert await queue.set_progress(conn, job_id, worker_id="w1", progress=0.25) is True
        assert await queue.set_progress(conn, job_id, worker_id="w1", progress=0.5) is False  # throttled
        assert (
            await queue.set_progress(conn, job_id, worker_id="w1", progress=7) is True
        )  # final: clamped to 1
        with pytest.raises(queue.LeaseLostError):
            await queue.set_progress(conn, job_id, worker_id="someone-else", progress=0.9)
    assert await pool.fetchval("SELECT progress FROM jobs WHERE id = $1", job_id) == 1.0

    async def published() -> bool:
        return [e["job"]["progress"] for _, e in listener.events if e["type"] == "job"][-2:] == [0.25, 1.0]

    await eventually(published, 5, "the progress JobEvents")
    assert {u for u, _ in listener.events} == {str(user_id)}

    # A new attempt starts from "unknown" again.
    await pool.execute("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", job_id)
    async with pool.acquire() as conn:
        assert await queue.claim(conn, worker_id="w2", kinds=["transcribe"]) is not None
    assert await pool.fetchval("SELECT progress FROM jobs WHERE id = $1", job_id) is None


class OneWordTranscriber:
    model_name = "fake"

    def transcribe(self, audio: Any) -> ChunkTranscript:
        return ChunkTranscript(words=[RawWord(" hi", 0.5, 0.9, 0.9)], language="en")


async def test_the_transcribe_handler_reports_progress(
    pool: asyncpg.Pool, dsn: str, listener: Listener
) -> None:
    _, project_id, media_id = await uploaded_media(pool, "transcribing")
    fixture = Path(__file__).parent / "fixtures" / "speech_9s.m4a"
    key = await pool.fetchval(
        "UPDATE media SET duration_ms = 9276 WHERE id = $1 RETURNING storage_key", media_id
    )
    storage = InMemoryStorage()
    await storage.put_bytes(key, fixture.read_bytes(), content_type="audio/mp4")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn, kind="transcribe", payload={"media_id": str(media_id)}, project_id=project_id
        )
    handler = make_transcribe_handler(lambda s: OneWordTranscriber())
    async with running(media_worker_for(pool, dsn, storage, name="progress")) as worker:
        worker.handlers["transcribe"] = handler

        async def done() -> bool:
            return bool(await pool.fetchval("SELECT state = 'succeeded' FROM jobs WHERE id = $1", job_id))

        await eventually(done, 30, "the transcribe job")
    assert await pool.fetchval("SELECT progress FROM jobs WHERE id = $1", job_id) == 1.0
    assert (await media_row(pool, media_id))["state"] == "ready"

    async def published() -> bool:
        return any(e["type"] == "job" and e["job"]["progress"] == 1.0 for _, e in listener.events)

    await eventually(published, 5, "a JobEvent carrying the progress")


# --- review fixes: stale completion claims, mark_failed, progress, production wiring -------


async def test_backstop_reverts_a_stale_completing_claim(pool: asyncpg.Pool, listener: Listener) -> None:
    user_id, _, media_id = await uploaded_media(pool, "uploading")
    await pool.execute(
        "UPDATE media SET state = 'completing', claim_token = 'dead-request' WHERE id = $1", media_id
    )
    assert await revert_stale_completions(pool, ttl_s=3600) == 0  # still fresh: left alone
    assert (await media_row(pool, media_id))["state"] == "completing"

    assert await revert_stale_completions(pool, ttl_s=0) == 1
    row = await pool.fetchrow("SELECT state, claim_token FROM media WHERE id = $1", media_id)
    assert row is not None and tuple(row) == ("uploading", None)

    async def event() -> bool:
        return listener.media_states(media_id) == ["uploading"]

    await eventually(event, 5, "the reverted MediaEvent")
    assert {u for u, _ in listener.events} == {str(user_id)}


async def test_mark_failed_leaves_a_completing_upload_alone(pool: asyncpg.Pool) -> None:
    _, _, media_id = await uploaded_media(pool, "uploading")
    await pool.execute("UPDATE media SET state = 'completing', claim_token = 't' WHERE id = $1", media_id)
    async with pool.acquire() as conn:
        assert await media_worker.mark_failed(conn, media_id, "nope") is None
    assert (await media_row(pool, media_id))["state"] == "completing"


async def test_a_retry_clears_progress(pool: asyncpg.Pool) -> None:
    _, project_id, media_id = await uploaded_media(pool, "transcribing")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn, kind="transcribe", payload={"media_id": str(media_id)}, project_id=project_id
        )
        assert await queue.claim(conn, worker_id="w", kinds=["transcribe"]) is not None
        await queue.set_progress(conn, job_id, worker_id="w", progress=0.5)
        await queue.fail(conn, job_id, worker_id="w", error="flaky")
    row = await pool.fetchrow("SELECT state, progress FROM jobs WHERE id = $1", job_id)
    assert row is not None and (row["state"], row["progress"]) == ("queued", None)


async def test_progress_reaches_1_only_after_the_transcript_commits(
    pool: asyncpg.Pool, dsn: str, listener: Listener
) -> None:
    _, project_id, media_id = await uploaded_media(pool, "transcribing")
    key = await pool.fetchval(
        "UPDATE media SET duration_ms = 9276 WHERE id = $1 RETURNING storage_key", media_id
    )
    storage = InMemoryStorage()
    await storage.put_bytes(key, FIXTURE.read_bytes(), content_type="audio/mp4")
    async with pool.acquire() as conn:
        job_id = await queue.enqueue(
            conn, kind="transcribe", payload={"media_id": str(media_id)}, project_id=project_id
        )
    worker = media_worker_for(pool, dsn, storage)
    worker.handlers["transcribe"] = make_transcribe_handler(lambda s: OneWordTranscriber())
    async with running(worker):

        async def done() -> bool:
            return bool(await pool.fetchval("SELECT state = 'succeeded' FROM jobs WHERE id = $1", job_id))

        await eventually(done, 30, "the transcribe job")

    def progress_events() -> list[tuple[str, float | None]]:
        out: list[tuple[str, float | None]] = []
        for _, e in listener.events:
            if e["type"] == "job" and e["job"]["id"] == str(job_id) and e["job"]["progress"] is not None:
                out.append(("job", round(e["job"]["progress"], 3)))  # real: 0.95 is 0.9499...
            elif (
                e["type"] == "media" and e["media"]["id"] == str(media_id) and e["media"]["state"] == "ready"
            ):
                out.append(("ready", None))
        return out

    async def all_seen() -> bool:
        return ("job", 1.0) in progress_events()

    await eventually(all_seen, 5, "the final progress event")
    seen = progress_events()
    # The one chunk reports 0.95 (the cap); 1.0 comes only after ready (the commit).
    assert seen.index(("job", 0.95)) < seen.index(("ready", None)) < seen.index(("job", 1.0)), seen


FIXTURE = Path(__file__).parent / "fixtures" / "speech_9s.m4a"


class SelectivelyBrokenStorage(InMemoryStorage):
    """Reads of the keys in `broken` fail with a retryable error; everything else works."""

    def __init__(self) -> None:
        super().__init__()
        self.broken: set[str] = set()

    async def head(self, key: str) -> ObjectInfo | None:
        if key in self.broken:
            raise ConnectionError("bucket unreachable")
        return await super().head(key)


async def test_serve_with_the_default_wiring(
    pool: asyncpg.Pool, dsn: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """serve(handlers=None): the production handlers, on_dead hook and backstop are active."""
    settings = Settings(database_url=dsn, upload_complete_claim_ttl_s=0)
    # The default transcriber is looked up per (model, compute type): swap in a fake.
    monkeypatch.setitem(
        transcribe_module._TRANSCRIBERS,
        (settings.whisper_model, settings.whisper_compute_type),
        OneWordTranscriber(),
    )
    storage = SelectivelyBrokenStorage()

    async def media_with_probe(*, broken: bool) -> uuid.UUID:
        _, project_id, media_id = await uploaded_media(pool, "uploaded")
        key = await pool.fetchval("SELECT storage_key FROM media WHERE id = $1", media_id)
        await storage.put_bytes(key, FIXTURE.read_bytes(), content_type="audio/mp4")
        if broken:
            storage.broken.add(key)
        async with pool.acquire() as conn:
            await queue.enqueue(
                conn,
                kind="probe",
                payload={"media_id": str(media_id)},
                project_id=project_id,
                dedupe_key=f"probe:{media_id}",
                max_attempts=1,
            )
        return media_id

    dies = await media_with_probe(broken=True)  # dead-lettered on its only attempt
    works = await media_with_probe(broken=False)  # the whole pipeline, fake transcriber
    _, _, orphan = await uploaded_media(pool, "transcribing")  # no job at all: the backstop
    _, _, stale = await uploaded_media(pool, "uploading")  # a dead completion claim: the backstop
    await pool.execute("UPDATE media SET state = 'completing', claim_token = 'gone' WHERE id = $1", stale)

    serving = asyncio.create_task(
        serve(
            settings,
            storage_factory=lambda s: storage,
            worker_settings=WorkerSettings(
                idle_poll_max_seconds=0.2, maintenance_interval_seconds=0.2, grace_seconds=1
            ),
            install_signal_handlers=False,
        )
    )
    try:

        async def settled() -> bool:
            rows = await pool.fetch(
                "SELECT id, state FROM media WHERE id = ANY($1::uuid[])", [dies, works, orphan, stale]
            )
            states = {r["id"]: r["state"] for r in rows}
            # Peaks run as their own job and may land after "ready" (by design), so wait for them too.
            peaks = await pool.fetchval("SELECT peaks_key FROM media WHERE id = $1", works)
            return peaks is not None and states == {
                dies: "failed",
                works: "ready",
                orphan: "failed",
                stale: "uploading",
            }

        await eventually(settled, 60, "the default worker to settle every media")
    finally:
        serving.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.wait_for(serving, 20)
    assert (await media_row(pool, dies))["error"] == PROBE_FAILED_MESSAGE  # by the default on_dead hook
    assert (await media_row(pool, orphan))["error"] == TRANSCRIBE_FAILED_MESSAGE  # by the backstop
    assert await pool.fetchval("SELECT count(*) FROM transcripts WHERE media_id = $1", works) == 1
    assert await pool.fetchval("SELECT peaks_key FROM media WHERE id = $1", works) is not None
