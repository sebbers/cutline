"""End to end: the whole Phase 1 backend, from sign-in to a saved edit.

Real: Postgres (a throwaway, migrated database), the FastAPI app served by uvicorn on
a loopback port with its real lifespan (pool, LISTEN hub, SSE), the magic-link routes,
the job queue, the worker runner and the probe/peaks/transcribe handlers (real
ffprobe/ffmpeg on a real speech clip). Fake: storage (InMemoryStorage, which the test
PUTs parts into the way a browser would), the email sender (it records the link) and
the transcriber (deterministic words, so the test doesn't need the Whisper model).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import socket
import struct
import subprocess
import sys
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit, urlunsplit

import asyncpg
import httpx
import pytest
import uvicorn

from cutline_api.app import create_app
from cutline_core import queue
from cutline_core.email import RecordingEmailSender
from cutline_core.models import Job, JobEvent, ServerEvent
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage
from cutline_worker.handlers import fail_stuck_media, on_dead
from cutline_worker.peaks import peaks_handler
from cutline_worker.probe import probe_handler
from cutline_worker.runner import Worker
from cutline_worker.transcribe import ChunkTranscript, RawWord, make_transcribe_handler

pytestmark = pytest.mark.db

ROOT = Path(__file__).resolve().parents[2]
ALEMBIC_INI = ROOT / "api" / "alembic.ini"
CLIP = ROOT / "worker" / "tests" / "fixtures" / "speech_9s.m4a"
# Small parts so the clip (about 38 KB) really goes up as a multipart upload.
PART_SIZE = 16 * 1024

# What the fake transcriber hears, in seconds from the start of the chunk.
SPOKEN = [("Cutting", 0.40, 0.90), ("tape", 1.00, 1.40), ("by", 1.60, 1.80), ("transcript", 1.90, 2.70)]


class FakeTranscriber:
    model_name = "fake-e2e"

    def transcribe(self, audio: Any) -> ChunkTranscript:
        assert len(audio) > 16000  # it really got decoded audio
        return ChunkTranscript(words=[RawWord(f" {t}", s, e, 0.9) for t, s, e in SPOKEN], language="en")


# --- infrastructure --------------------------------------------------------------------


def _with_database(url: str, name: str) -> str:
    return urlunsplit(urlsplit(url)._replace(path=f"/{name}"))


@pytest.fixture(scope="module")
async def dsn() -> AsyncIterator[str]:
    base = get_settings().database_url
    name = f"cutline_e2e_{uuid.uuid4().hex[:12]}"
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


@dataclass
class Backend:
    base_url: str
    settings: Settings
    storage: InMemoryStorage
    email: RecordingEmailSender
    pool: asyncpg.Pool  # the worker's pool; the api has its own from its lifespan


@pytest.fixture
async def backend(dsn: str) -> AsyncIterator[Backend]:
    settings = Settings(
        database_url=dsn,
        session_cookie_secure=False,  # the test talks plain http to 127.0.0.1
        upload_part_size_bytes=PART_SIZE,
        public_base_url="http://localhost:5173",
    )
    storage, email = InMemoryStorage(), RecordingEmailSender()
    app = create_app(settings)
    app.state.settings, app.state.storage, app.state.email_sender = settings, storage, email

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning", lifespan="on"))
    serving = asyncio.create_task(server.serve(sockets=[sock]))

    pool = await asyncpg.create_pool(dsn, min_size=1, max_size=8)
    assert pool is not None
    worker = Worker(
        pool,
        settings=settings,
        storage=storage,
        handlers={
            "probe": probe_handler,
            "peaks": peaks_handler,
            "transcribe": make_transcribe_handler(lambda s: FakeTranscriber()),
        },
        dsn=dsn,
        concurrency=2,
        idle_poll_max_seconds=0.2,
        on_dead=on_dead,
        maintenance=fail_stuck_media,
    )
    working = asyncio.create_task(worker.run())
    try:
        await eventually(lambda: _true(server.started), 15, "uvicorn to start")
        yield Backend(f"http://127.0.0.1:{port}", settings, storage, email, pool)
    finally:
        worker.stop()
        await asyncio.wait_for(working, 20)
        app.state.events_hub.begin_shutdown()  # end open SSE streams so uvicorn can stop
        server.should_exit = True
        await asyncio.wait_for(serving, 20)
        await pool.close()
        sock.close()


async def _true(value: bool) -> bool:
    return value


async def eventually(check: Callable[[], Awaitable[bool]], within: float, what: str) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + within
    while not await check():
        if loop.time() > deadline:
            raise AssertionError(f"timed out after {within} s waiting for {what}")
        await asyncio.sleep(0.05)


@dataclass
class EventStream:
    """A real SSE connection to GET /v1/events, parsed into (event, data) pairs."""

    events: list[tuple[str, dict[str, Any]]] = field(default_factory=list)
    connected: asyncio.Event = field(default_factory=asyncio.Event)
    task: asyncio.Task[None] | None = None

    def media(self, media_id: str) -> list[dict[str, Any]]:
        return [d["media"] for e, d in self.events if e == "media" and d["media"]["id"] == media_id]

    def jobs(self) -> list[dict[str, Any]]:
        return [d["job"] for e, d in self.events if e == "job"]


async def open_stream(client: httpx.AsyncClient) -> EventStream:
    stream = EventStream()

    async def read() -> None:
        async with client.stream("GET", "/v1/events", timeout=httpx.Timeout(10, read=None)) as resp:
            assert resp.status_code == 200
            assert resp.headers["content-type"].startswith("text/event-stream")
            event = None
            async for line in resp.aiter_lines():
                if line.startswith(": connected"):
                    stream.connected.set()
                elif line.startswith("event: "):
                    event = line.removeprefix("event: ")
                elif line.startswith("data: ") and event is not None:
                    stream.events.append((event, json.loads(line.removeprefix("data: "))))
                    event = None

    stream.task = asyncio.create_task(read())
    await asyncio.wait_for(stream.connected.wait(), 10)
    return stream


async def sign_in(backend: Backend, email: str) -> httpx.AsyncClient:
    """The real magic-link flow: request a link, read it from the recorded email, verify."""
    client = httpx.AsyncClient(base_url=backend.base_url, timeout=10)
    r = await client.post("/v1/auth/magic-link", json={"email": email})
    assert r.status_code == 202, r.text
    link = backend.email.last_link_to(email)
    assert link.startswith("http://localhost:5173/auth/verify?token=")
    token = parse_qs(urlsplit(link).query)["token"][0]
    r = await client.post("/v1/auth/verify", json={"token": token})
    assert r.status_code == 200, r.text
    assert r.json()["user"]["email"] == email
    me = await client.get("/v1/auth/me")
    assert me.status_code == 200 and me.json()["email"] == email
    return client


def put_part_like_a_browser(storage: InMemoryStorage, url: str, data: bytes) -> str:
    """PUT one part to its presigned URL; the ETag response header is what the browser keeps."""
    query = parse_qs(urlsplit(url).query)
    return storage.put_part(query["uploadId"][0], int(query["partNumber"][0]), data)


def parse_peaks_per_doc(data: bytes) -> tuple[int, int, int, list[tuple[int, int]]]:
    """docs/peaks-format.md, version 1, read independently of the worker's own parser."""
    magic, version, fmt, bucket_ms, count, decoded_ms = struct.unpack_from("<4sBBHII", data, 0)
    assert (magic, version, fmt) == (b"CLPK", 1, 1)
    assert len(data) == 16 + 4 * count
    pairs = [struct.unpack_from("<hh", data, 16 + 4 * i) for i in range(count)]
    return bucket_ms, count, decoded_ms, pairs


def collapse(states: list[str]) -> list[str]:
    out: list[str] = []
    for s in states:
        if not out or out[-1] != s:
            out.append(s)
    return out


# --- the flow ----------------------------------------------------------------------------


@pytest.mark.timeout(120)
async def test_sign_in_upload_process_and_edit(backend: Backend) -> None:
    async with contextlib.AsyncExitStack() as stack:
        alice = await sign_in(backend, "alice@example.com")
        stack.push_async_callback(alice.aclose)
        bob = await sign_in(backend, "bob@example.com")
        stack.push_async_callback(bob.aclose)
        alice_events = await open_stream(alice)
        bob_events = await open_stream(bob)

        # Project and upload.
        r = await alice.post("/v1/projects", json={"title": "Episode 12"})
        assert r.status_code == 201, r.text
        project_id = r.json()["id"]
        clip = CLIP.read_bytes()
        r = await alice.post(
            f"/v1/projects/{project_id}/media",
            json={"filename": "episode-12.m4a", "size_bytes": len(clip), "mime": "audio/mp4"},
        )
        assert r.status_code == 201, r.text
        init = r.json()
        media_id = init["media_id"]
        assert init["part_size_bytes"] == PART_SIZE
        assert init["part_count"] == -(-len(clip) // PART_SIZE) > 1
        numbers = list(range(1, init["part_count"] + 1))
        r = await alice.post(f"/v1/media/{media_id}/upload/parts", json={"part_numbers": numbers})
        assert r.status_code == 200, r.text
        parts = []
        for p in r.json()["parts"]:
            n = p["part_number"]
            chunk = clip[(n - 1) * PART_SIZE : n * PART_SIZE]
            parts.append(
                {"part_number": n, "etag": put_part_like_a_browser(backend.storage, p["url"], chunk)}
            )
        r = await alice.post(f"/v1/media/{media_id}/upload/complete", json={"parts": parts})
        assert r.status_code == 200, r.text
        assert r.json()["media"]["state"] == "uploaded"
        probe_job_id = r.json()["job_id"]

        # The worker takes it from here: probe, then transcribe and peaks.
        async def processed() -> bool:
            media = (await alice.get(f"/v1/media/{media_id}")).json()
            return bool(media["state"] == "ready" and media["peaks_url"])

        await eventually(processed, 60, "the media to be ready with peaks")

        def job_succeeded(kind: str) -> bool:
            jobs = [j for j in alice_events.jobs() if j["kind"] == kind]
            return bool(jobs) and jobs[-1]["state"] == "succeeded"

        async def streamed() -> bool:
            # Media "ready" and peaks_url are written inside the jobs, before the runner
            # marks them succeeded, so wait for the JobEvents too.
            states = [m["state"] for m in alice_events.media(media_id)]
            return (
                "ready" in states
                and any(m["peaks_url"] for m in alice_events.media(media_id))
                and job_succeeded("transcribe")
                and job_succeeded("peaks")
            )

        await eventually(
            streamed, 10, "the ready and peaks MediaEvents and the succeeded transcribe and peaks jobs on SSE"
        )

        # The states arrived live, in order, on alice's stream.
        states = collapse([m["state"] for m in alice_events.media(media_id)])
        assert states == ["uploaded", "probing", "transcribing", "ready"], states
        job_kinds = {j["kind"] for j in alice_events.jobs()}
        assert job_kinds == {"probe", "transcribe", "peaks"}
        transcribe_jobs = [j for j in alice_events.jobs() if j["kind"] == "transcribe"]
        assert transcribe_jobs[-1]["state"] == "succeeded"
        assert any(j["progress"] == 1.0 for j in transcribe_jobs)

        # ...and nothing of alice's reached bob, although bob's stream is live (below).
        assert bob_events.events == []

        # Media and peaks.
        media = (await alice.get(f"/v1/media/{media_id}")).json()
        assert media["mime"] == "audio/mp4" and media["has_video"] is False
        assert 9000 <= media["duration_ms"] <= 9500
        peaks_key = f"peaks/{media_id}/v1.bin"
        assert media["peaks_url"] == f"memory://{peaks_key}"
        bucket_ms, count, decoded_ms, pairs = parse_peaks_per_doc(await backend.storage.get_bytes(peaks_key))
        assert bucket_ms == 10
        assert count == -(-decoded_ms // 10) or count == -(-decoded_ms // 10) + 1
        assert abs(decoded_ms - media["duration_ms"]) <= 50
        assert all(lo <= hi for lo, hi in pairs)
        assert max(hi for _, hi in pairs) > 1000  # there is speech in there, not silence

        # The transcript.
        r = await alice.get(f"/v1/media/{media_id}/transcript")
        assert r.status_code == 200, r.text
        transcript = r.json()
        assert transcript["version"] == 1 and transcript["model"] == "fake-e2e"
        assert [(w["index"], w["text"], w["start_ms"], w["end_ms"]) for w in transcript["words"]] == [
            (i, t, round(s * 1000), round(e * 1000)) for i, (t, s, e) in enumerate(SPOKEN)
        ]
        assert (await bob.get(f"/v1/media/{media_id}/transcript")).status_code == 404

        # The edit: cut "tape by", save revision 1, then a stale save is a 409 (C6).
        edit_url = f"/v1/projects/{project_id}/edit"
        cut = {"kind": "words", "start_word": 1, "end_word": 3}
        body = {"base_revision": 0, "base_transcript_version": 1, "cuts": [cut]}
        r = await alice.put(edit_url, json=body)
        assert r.status_code == 200, r.text
        assert r.json()["revision"] == 1 and r.json()["cuts"] == [cut]
        assert r.json()["transcript_id"] == transcript["id"]
        stale = await alice.put(edit_url, json={**body, "cuts": []})
        assert stale.status_code == 409
        assert stale.json()["error"]["code"] == "stale_revision"
        assert stale.json()["current"]["revision"] == 1
        assert (await alice.get(edit_url)).json()["revision"] == 1

        # The job status routes reflect success (the polling fallback for SSE).
        r = await alice.get(f"/v1/jobs/{probe_job_id}")
        assert r.status_code == 200 and r.json()["state"] == "succeeded", r.text
        r = await alice.get(f"/v1/jobs/{transcribe_jobs[-1]['id']}")
        assert r.json()["state"] == "succeeded" and r.json()["progress"] == 1.0
        assert (await bob.get(f"/v1/jobs/{probe_job_id}")).status_code == 404

        # Bob's stream was live all along: an event for bob reaches it, and only it.
        bob_id = (await bob.get("/v1/auth/me")).json()["id"]
        job = Job.model_validate((await alice.get(f"/v1/jobs/{probe_job_id}")).json())
        async with backend.pool.acquire() as conn:
            await queue.publish_event(conn, uuid.UUID(bob_id), ServerEvent(JobEvent(type="job", job=job)))

        async def bob_got_it() -> bool:
            return len(bob_events.events) == 1

        await eventually(bob_got_it, 10, "bob's own event")
        before = len(alice_events.events)
        await asyncio.sleep(0.3)
        assert len(alice_events.events) == before

        for s in (alice_events, bob_events):
            assert s.task is not None
            s.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await s.task
