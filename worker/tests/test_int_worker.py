"""Integration: the real worker process and the real handlers against the real queue.

Covers what crosses tracks: the default S3 storage factory (Track A's S3Storage, used by
Track B's runner), and failures that reach a job's last attempt.

Runs in a throwaway, migrated database so a real worker never claims jobs that other
test modules leave behind.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import subprocess
import sys
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from cutline_core import queue
from cutline_core.settings import Settings, get_settings
from cutline_worker.handlers import HANDLERS
from cutline_worker.runner import Worker, s3_storage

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
        """INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes)
           VALUES ($1, $2, $3, 'talk.m4a', 'audio/mp4', 1000) RETURNING id""",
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
            return "kinds=peaks,probe,transcribe" in log_path.read_text()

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
