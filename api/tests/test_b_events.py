"""Track B: SSE fan-out and job status against real Postgres and a real uvicorn server.

The app runs in-process under uvicorn on a free port with its lifespan (pool and
events hub), against a throwaway migrated database. `current_user` (Track A) is
overridden: the test user id travels in an X-Test-User header.
"""

from __future__ import annotations

import asyncio
import json
import signal
import socket
import subprocess
import sys
import time
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Header

from cutline_api.app import create_app
from cutline_api.errors import ApiError
from cutline_api.events_hub import EventsHub
from cutline_api.routes.auth import current_user
from cutline_core import queue
from cutline_core.models import Job, ServerEvent, User
from cutline_core.models.events import JobEvent
from cutline_core.settings import Settings, get_settings

pytestmark = pytest.mark.db

ALEMBIC_INI = Path(__file__).resolve().parents[1] / "alembic.ini"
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


async def _test_user(x_test_user: Annotated[str | None, Header()] = None) -> User:
    if x_test_user is None:
        raise ApiError(401, "unauthorized", "No session")
    return User(id=uuid.UUID(x_test_user), email="t@example.com", created_at=datetime.now(UTC))


@dataclass
class Server:
    app: FastAPI
    url: str
    dsn: str

    @property
    def hub(self) -> EventsHub:
        hub = self.app.state.events_hub
        assert isinstance(hub, EventsHub)
        return hub


@pytest.fixture(scope="module")
async def server(dsn: str) -> AsyncIterator[Server]:
    app = create_app(Settings(database_url=dsn))
    app.dependency_overrides[current_user] = _test_user
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    config = uvicorn.Config(app, lifespan="on", log_level="warning", timeout_graceful_shutdown=2)
    uv = uvicorn.Server(config)
    task = asyncio.create_task(uv.serve(sockets=[sock]))
    try:
        deadline = time.monotonic() + 10
        while not uv.started:
            assert time.monotonic() < deadline, "uvicorn did not start"
            assert not task.done(), task
            await asyncio.sleep(0.02)
        srv = Server(app=app, url=f"http://127.0.0.1:{port}", dsn=dsn)
        await asyncio.wait_for(srv.hub.connected.wait(), 10)
        yield srv
    finally:
        uv.should_exit = True
        await asyncio.wait_for(task, 10)
        sock.close()


@pytest.fixture
async def db(server: Server) -> AsyncIterator[asyncpg.Connection]:
    conn = await asyncpg.connect(server.dsn)
    await conn.execute("TRUNCATE jobs, users CASCADE")
    hub = server.hub
    saved = (hub.keepalive_seconds, hub.queue_size, hub.max_stream_seconds)
    try:
        yield conn
    finally:
        hub.keepalive_seconds, hub.queue_size, hub.max_stream_seconds = saved
        await conn.close()


async def _user(db: asyncpg.Connection) -> uuid.UUID:
    user_id: uuid.UUID = await db.fetchval(
        "INSERT INTO users (email) VALUES ($1) RETURNING id", f"u{uuid.uuid4().hex[:8]}@example.com"
    )
    return user_id


async def _project(db: asyncpg.Connection, owner: uuid.UUID) -> uuid.UUID:
    project_id: uuid.UUID = await db.fetchval(
        "INSERT INTO projects (owner_id, title) VALUES ($1, 'P') RETURNING id", owner
    )
    return project_id


def _job_event(job_id: uuid.UUID, state: str = "running") -> ServerEvent:
    now = datetime.now(UTC)
    job = Job.model_validate(
        {
            "id": job_id,
            "kind": "transcribe",
            "state": state,
            "attempts": 1,
            "max_attempts": 5,
            "created_at": now,
            "updated_at": now,
        }
    )
    return ServerEvent(JobEvent(type="job", job=job))


async def _eventually(check: Callable[[], bool], within: float, what: str) -> None:
    deadline = time.monotonic() + within
    while not check():
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out after {within} s waiting for {what}")
        await asyncio.sleep(0.02)


# --- an SSE client ---------------------------------------------------------------------


@dataclass
class Stream:
    status: int
    headers: httpx.Headers
    messages: asyncio.Queue[dict[str, str]] = field(default_factory=asyncio.Queue)

    async def next(self, within: float = 5.0, *, comments: bool = False) -> dict[str, str]:
        """The next event (or, with comments=True, the next message of any kind)."""
        async with asyncio.timeout(within):
            while True:
                msg = await self.messages.get()
                assert "end" not in msg, "the stream ended"
                if comments or "data" in msg:
                    return msg

    async def ends(self, within: float = 5.0) -> None:
        """Wait for the server to end the stream (skipping anything before that)."""
        async with asyncio.timeout(within):
            while "end" not in await self.messages.get():
                pass

    async def nothing_for(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while (left := deadline - time.monotonic()) > 0:
            try:
                msg = await asyncio.wait_for(self.messages.get(), left)
            except TimeoutError:
                return
            assert "data" not in msg, f"unexpected event {msg}"


@asynccontextmanager
async def _open_stream(server: Server, user_id: uuid.UUID) -> AsyncIterator[Stream]:
    async with (
        httpx.AsyncClient(base_url=server.url, timeout=httpx.Timeout(10, read=None)) as client,
        client.stream("GET", "/v1/events", headers={"X-Test-User": str(user_id)}) as resp,
    ):
        stream = Stream(status=resp.status_code, headers=resp.headers)

        async def read() -> None:
            current: dict[str, str] = {}
            try:
                await parse(current)
            except httpx.HTTPError:
                pass
            stream.messages.put_nowait({"end": ""})  # the server ended the stream

        async def parse(current: dict[str, str]) -> None:
            async for line in resp.aiter_lines():
                if line == "":
                    if current:
                        stream.messages.put_nowait(current)
                    current = {}
                elif line.startswith(":"):
                    stream.messages.put_nowait({"comment": line[1:].strip()})
                else:
                    key, _, value = line.partition(":")
                    current[key] = value.removeprefix(" ")

        reader = asyncio.create_task(read())
        try:
            assert await stream.next(comments=True) == {"comment": "connected"}
            assert await stream.next(comments=True) == {"retry": "3000"}
            yield stream
        finally:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)


async def _publish(dsn: str, user_id: uuid.UUID, event: ServerEvent) -> None:
    conn = await asyncpg.connect(dsn)  # a separate connection, like the worker's
    try:
        await queue.publish_event(conn, user_id, event)
    finally:
        await conn.close()


# --- SSE -------------------------------------------------------------------------------


async def test_event_reaches_only_its_users_streams(server: Server, db: asyncpg.Connection) -> None:
    alice, bob = await _user(db), await _user(db)
    async with (
        _open_stream(server, alice) as a1,
        _open_stream(server, alice) as a2,
        _open_stream(server, bob) as b,
    ):
        assert a1.status == 200 and a1.headers["content-type"].startswith("text/event-stream")
        assert a1.headers["cache-control"] == "no-cache"
        await _eventually(lambda: server.hub.subscriber_count() == 3, 5, "three subscribers")

        job_id = uuid.uuid4()
        await _publish(server.dsn, alice, _job_event(job_id))
        for stream in (a1, a2):  # every one of alice's tabs gets it
            msg = await stream.next()
            assert msg["event"] == "job"
            data = json.loads(msg["data"])
            assert data["type"] == "job" and data["job"]["id"] == str(job_id)
            assert data["job"]["state"] == "running"
        await b.nothing_for(0.5)

        # A real state change: enqueueing a job for bob's project tells bob only.
        project = await _project(db, bob)
        enqueued = await queue.enqueue(db, kind="probe", payload={}, project_id=project)
        msg = await b.next()
        assert msg["event"] == "job" and json.loads(msg["data"])["job"]["id"] == str(enqueued)
        await a1.nothing_for(0.3)


async def test_ping_events(server: Server, db: asyncpg.Connection) -> None:
    server.hub.keepalive_seconds = 0.2
    async with _open_stream(server, await _user(db)) as stream:
        for _ in range(3):
            assert await stream.next(5) == {"event": "ping", "data": "{}"}


async def test_streams_end_after_their_maximum_lifetime(server: Server, db: asyncpg.Connection) -> None:
    server.hub.max_stream_seconds = 0.5
    user = await _user(db)
    async with _open_stream(server, user) as stream:
        await stream.ends(10)
    await _eventually(lambda: server.hub.subscriber_count(user) == 0, 5, "cleanup")


async def test_disconnect_unsubscribes(server: Server, db: asyncpg.Connection) -> None:
    user = await _user(db)
    async with _open_stream(server, user):
        await _eventually(lambda: server.hub.subscriber_count(user) == 1, 5, "the subscription")
    # Cleaned up promptly, without waiting for the 15 s keepalive.
    await _eventually(lambda: server.hub.subscriber_count(user) == 0, 3, "cleanup after disconnect")
    assert server.hub.subscriber_count() == 0


async def test_listen_connection_killed_reconnects_and_ends_streams_for_a_catch_up(
    server: Server, db: asyncpg.Connection
) -> None:
    hub = server.hub
    user = await _user(db)
    async with _open_stream(server, user) as stream:
        await _eventually(lambda: hub.subscriber_count(user) == 1, 5, "the subscription")
        before = hub.connections
        old_pid = hub.server_pid
        assert old_pid is not None
        assert await db.fetchval("SELECT pg_terminate_backend($1)", old_pid)
        await _eventually(lambda: hub.connections > before and hub.connected.is_set(), 15, "a reconnect")
        assert hub.server_pid not in (None, old_pid)
        # Events may have been missed meanwhile, so the stream is ended: the client
        # reconnects and polls to catch up.
        await stream.ends(10)

    async with _open_stream(server, user) as again:
        await _eventually(lambda: hub.subscriber_count(user) == 1, 5, "the new subscription")
        job_id = uuid.uuid4()
        await _publish(server.dsn, user, _job_event(job_id, "succeeded"))
        msg = await again.next()
        assert json.loads(msg["data"])["job"]["id"] == str(job_id)


async def test_slow_stream_is_dropped_not_buffered(server: Server, db: asyncpg.Connection) -> None:
    hub = server.hub
    hub.queue_size = 3
    user = await _user(db)
    slow = hub.subscribe(user)  # never read
    fine = hub.subscribe(user)
    try:
        for i in range(4):
            await _publish(server.dsn, user, _job_event(uuid.uuid4()))
            if i < 3:  # keep the reader that does read drained
                await _eventually(lambda: fine._queue.qsize() == 1, 5, "delivery")
                await fine.get()
        await _eventually(lambda: slow.closed, 5, "the slow stream to be dropped")
        assert hub.subscriber_count(user) == 1  # only the slow one was dropped
        assert await slow.get() is None  # its stream ends rather than replaying a backlog
        assert not fine.closed
    finally:
        hub.unsubscribe(slow)
        hub.unsubscribe(fine)


async def test_malformed_payloads_are_ignored(server: Server, db: asyncpg.Connection) -> None:
    user = await _user(db)
    async with _open_stream(server, user) as stream:
        await _eventually(lambda: server.hub.subscriber_count(user) == 1, 5, "the subscription")
        for junk in ["not json", "{}", json.dumps({"user_id": str(user), "event": {"type": "nope"}})]:
            await db.execute("SELECT pg_notify($1, $2)", queue.EVENTS_CHANNEL, junk)
        job_id = uuid.uuid4()
        await _publish(server.dsn, user, _job_event(job_id))
        msg = await stream.next()
        assert json.loads(msg["data"])["job"]["id"] == str(job_id)
        assert server.hub.connected.is_set()


# --- GET /v1/jobs/{id} -----------------------------------------------------------------


async def _get(server: Server, path: str, user: uuid.UUID | None) -> httpx.Response:
    headers = {} if user is None else {"X-Test-User": str(user)}
    async with httpx.AsyncClient(base_url=server.url, timeout=10) as client:
        return await client.get(path, headers=headers)


async def test_job_status_is_owner_only(server: Server, db: asyncpg.Connection) -> None:
    owner, stranger = await _user(db), await _user(db)
    project = await _project(db, owner)
    job_id = await queue.enqueue(db, kind="transcribe", payload={"media_id": "m"}, project_id=project)
    orphan = await queue.enqueue(db, kind="probe", payload={})

    resp = await _get(server, f"/v1/jobs/{job_id}", owner)
    assert resp.status_code == 200, resp.text
    body: dict[str, Any] = resp.json()
    assert (body["id"], body["kind"], body["state"], body["attempts"]) == (
        str(job_id),
        "transcribe",
        "queued",
        0,
    )
    assert body["project_id"] == str(project)
    assert "payload" not in body and "locked_by" not in body

    not_found = {"error": {"code": "not_found", "message": "Job not found"}}
    for path, user in [
        (f"/v1/jobs/{job_id}", stranger),  # someone else's job: 404, not 403 (C8)
        (f"/v1/jobs/{orphan}", owner),  # no project, so nobody owns it
        (f"/v1/jobs/{uuid.uuid4()}", owner),
    ]:
        resp = await _get(server, path, user)
        assert resp.status_code == 404 and resp.json() == not_found


async def test_both_routes_need_a_user(server: Server, db: asyncpg.Connection) -> None:
    del db
    for path in (f"/v1/jobs/{uuid.uuid4()}", "/v1/events"):
        resp = await _get(server, path, None)
        assert resp.status_code == 401


async def test_server_shutdown_is_not_held_up_by_open_streams(dsn: str) -> None:
    """Uvicorn's default (timeout_graceful_shutdown=None) waits for open responses."""
    app = create_app(Settings(database_url=dsn))
    app.dependency_overrides[current_user] = _test_user
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    uv = uvicorn.Server(uvicorn.Config(app, lifespan="on", log_level="warning"))
    assert uv.config.timeout_graceful_shutdown is None
    # Uvicorn re-raises a captured SIGTERM once it has stopped; keep it from ending pytest.
    previous = signal.signal(signal.SIGTERM, lambda *_: None)
    task = asyncio.create_task(uv.serve(sockets=[sock]))
    try:
        await _eventually(lambda: uv.started, 10, "uvicorn to start")
        srv = Server(app=app, url=f"http://127.0.0.1:{port}", dsn=dsn)
        conn = await asyncpg.connect(dsn)
        try:
            user = await _user(conn)
        finally:
            await conn.close()
        async with _open_stream(srv, user) as stream:
            await _eventually(lambda: srv.hub.subscriber_count(user) == 1, 5, "the subscription")
            uv.handle_exit(signal.SIGTERM, None)  # what a SIGTERM does
            await stream.ends(10)
            await asyncio.wait_for(asyncio.shield(task), 10)
    finally:
        if not task.done():
            uv.force_exit = uv.should_exit = True
            await asyncio.wait_for(task, 10)
        sock.close()
        signal.signal(signal.SIGTERM, previous)
