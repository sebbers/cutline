"""Track A: auth, projects, media upload, edits, and the C8 route audit, against real Postgres.

Storage is InMemoryStorage and email is RecordingEmailSender. queue.enqueue and
queue.publish_event belong to Track B and still raise NotImplementedError here, so they
are replaced with recording fakes; the enqueue fake writes a real jobs row on the
caller's connection so the single-transaction guarantee can be checked.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import asyncpg
import httpx
import pytest
from fastapi import APIRouter, FastAPI
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute, iter_route_contexts

from cutline_api.app import create_app
from cutline_api.deps import BodySizeLimit, DbErrorGuard, SlidingWindowLimiter, client_ip, get_app_settings
from cutline_api.errors import install_error_handlers
from cutline_api.routes.auth import current_user
from cutline_core import queue
from cutline_core.email import (
    RecordingEmailSender,
    UnconfiguredEmailSender,
    UnsafeEmailConfig,
    check_email_config,
    sender_for,
)
from cutline_core.models import ServerEvent
from cutline_core.queries import edits as edits_q
from cutline_core.queries import media as media_q
from cutline_core.queries import users as users_q
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage

pytestmark = pytest.mark.db

MiB = 1024 * 1024


# --- fixtures -------------------------------------------------------------------------


@pytest.fixture(scope="session")
async def pool() -> AsyncIterator[asyncpg.Pool]:
    p = await asyncpg.create_pool(get_settings().database_url, min_size=2, max_size=16, command_timeout=30)
    assert p is not None
    try:
        yield p
    finally:
        await p.close()


@dataclass
class QueueRecorder:
    """Stands in for Track B's enqueue and publish_event."""

    jobs: list[dict[str, Any]] = field(default_factory=list)
    events: list[dict[str, Any]] = field(default_factory=list)
    fail_publish: bool = False

    async def enqueue(
        self,
        conn: asyncpg.Connection,
        *,
        kind: str,
        payload: Mapping[str, Any],
        project_id: UUID | None = None,
        dedupe_key: str | None = None,
        run_after: object = None,
        max_attempts: int = 5,
    ) -> UUID:
        job_id: UUID = await conn.fetchval(
            """INSERT INTO jobs (kind, payload, project_id, dedupe_key) VALUES ($1, $2::jsonb, $3, $4)
               ON CONFLICT (dedupe_key) DO UPDATE SET dedupe_key = EXCLUDED.dedupe_key RETURNING id""",
            kind,
            json.dumps(dict(payload)),
            project_id,
            dedupe_key,
        )
        self.jobs.append(
            {
                "kind": kind,
                "payload": dict(payload),
                "project_id": project_id,
                "dedupe_key": dedupe_key,
                "in_transaction": conn.is_in_transaction(),
                "conn": id(conn),
                "job_id": job_id,
            }
        )
        return job_id

    async def publish_event(self, conn: asyncpg.Connection, user_id: UUID, event: ServerEvent) -> None:
        self.events.append(
            {"user_id": user_id, "event": event, "in_transaction": conn.is_in_transaction(), "conn": id(conn)}
        )
        if self.fail_publish:
            raise RuntimeError("publish failed")


@dataclass
class Env:
    app: FastAPI
    pool: asyncpg.Pool
    storage: InMemoryStorage
    email: RecordingEmailSender
    queue: QueueRecorder
    settings: Settings
    stack: AsyncExitStack

    def configure(self, **changes: Any) -> None:
        self.settings = self.settings.model_copy(update=changes)

    async def client(self) -> httpx.AsyncClient:
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="https://testserver")
        return await self.stack.enter_async_context(c)

    async def sign_in(self, email: str | None = None) -> tuple[httpx.AsyncClient, dict[str, Any]]:
        """A client holding a session cookie, and the user."""
        email = email or new_email()
        c = await self.client()
        r = await c.post("/v1/auth/magic-link", json={"email": email})
        assert r.status_code == 202, r.text
        r = await c.post("/v1/auth/verify", json={"token": token_of(self.email.last_link_to(email))})
        assert r.status_code == 200, r.text
        return c, r.json()["user"]


@pytest.fixture
async def env(pool: asyncpg.Pool, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[Env]:
    app = create_app()  # no lifespan: the test pool and fakes go straight onto app.state
    storage, sender, recorder = InMemoryStorage(), RecordingEmailSender(), QueueRecorder()
    app.state.pool, app.state.storage, app.state.email_sender = pool, storage, sender
    monkeypatch.setattr(queue, "enqueue", recorder.enqueue)
    monkeypatch.setattr(queue, "publish_event", recorder.publish_event)
    async with AsyncExitStack() as stack:
        # The test database persists across runs, so the global magic-link cap (counted in
        # Postgres) would trip after a few runs. Tests of that cap set it explicitly.
        e = Env(app, pool, storage, sender, recorder, Settings(magic_link_global_rate_limit=10**9), stack)
        app.dependency_overrides[get_app_settings] = lambda: e.settings
        yield e


def new_email() -> str:
    return f"user-{uuid4().hex[:12]}@example.com"


def token_of(link: str) -> str:
    return parse_qs(urlsplit(link).query)["token"][0]


async def new_project(c: httpx.AsyncClient, title: str = "Episode") -> dict[str, Any]:
    r = await c.post("/v1/projects", json={"title": title})
    assert r.status_code == 201, r.text
    body: dict[str, Any] = r.json()
    return body


async def init_upload(
    c: httpx.AsyncClient, project_id: str, size: int = 10, mime: str = "audio/mpeg"
) -> httpx.Response:
    return await c.post(
        f"/v1/projects/{project_id}/media",
        json={"filename": "../../etc/passwd.mp3", "size_bytes": size, "mime": mime},
    )


async def upload(env: Env, c: httpx.AsyncClient, project_id: str, data: bytes) -> tuple[str, httpx.Response]:
    """Init, put every part into the fake bucket, complete. Returns (media_id, complete response)."""
    r = await init_upload(c, project_id, size=len(data))
    assert r.status_code == 201, r.text
    init = r.json()
    media_id, upload_id, part_size = init["media_id"], init["upload_id"], init["part_size_bytes"]
    numbers = list(range(1, init["part_count"] + 1))
    r = await c.post(f"/v1/media/{media_id}/upload/parts", json={"part_numbers": numbers})
    assert r.status_code == 200, r.text
    parts = [
        {
            "part_number": n,
            "etag": env.storage.put_part(upload_id, n, data[(n - 1) * part_size : n * part_size]),
        }
        for n in numbers
    ]
    return media_id, await c.post(f"/v1/media/{media_id}/upload/complete", json={"parts": parts})


async def seed_transcript(
    pool: asyncpg.Pool, project_id: str, words: list[tuple[str, int, int]], duration_ms: int
) -> None:
    """What Track C's worker leaves behind: ready media with transcript version 1."""
    async with pool.acquire() as conn, conn.transaction():
        media_id = await conn.fetchval(
            """INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes,
                                  duration_ms, has_video)
               VALUES ($1, 'ready', $2, 'a.mp3', 'audio/mpeg', 10, $3, false) RETURNING id""",
            UUID(project_id),
            f"media/{project_id}/{uuid4()}",
            duration_ms,
        )
        tid = await conn.fetchval(
            "INSERT INTO transcripts (media_id, version, model) VALUES ($1, 1, 'small.en') RETURNING id",
            media_id,
        )
        await conn.executemany(
            "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms) VALUES ($1, $2, $3, $4, $5)",
            [(tid, i, t, s, e) for i, (t, s, e) in enumerate(words)],
        )


WORDS = [("hello", 0, 400), ("um", 600, 800), ("world", 1000, 1500)]


# --- auth -----------------------------------------------------------------------------


async def test_magic_link_is_emailed_and_only_its_hash_stored(env: Env) -> None:
    email = new_email()
    c = await env.client()
    r = await c.post("/v1/auth/magic-link", json={"email": email.upper()})
    assert r.status_code == 202
    assert r.json() == {"ok": True}
    link = env.email.last_link_to(email)  # normalized to lower case
    assert link.startswith(f"{env.settings.public_base_url}{env.settings.magic_link_path}?token=")
    token = token_of(link)
    row = await env.pool.fetchrow(
        "SELECT token_hash, expires_at - created_at AS ttl, used_at FROM magic_links WHERE email = $1", email
    )
    assert row is not None
    assert row["token_hash"] == hashlib.sha256(token.encode()).digest()
    assert row["ttl"].total_seconds() == 15 * 60
    assert row["used_at"] is None


async def test_verify_sets_session_cookie_and_me_returns_user(env: Env) -> None:
    email = new_email()
    c = await env.client()
    await c.post("/v1/auth/magic-link", json={"email": email})
    r = await c.post("/v1/auth/verify", json={"token": token_of(env.email.last_link_to(email))})
    assert r.status_code == 200, r.text
    assert r.json()["user"]["email"] == email
    cookie = r.headers["set-cookie"]
    assert cookie.startswith("cutline_session=")
    assert "HttpOnly" in cookie and "SameSite=lax" in cookie and "Path=/" in cookie
    assert "Secure" in cookie  # the default
    session_token = c.cookies["cutline_session"]
    stored = await env.pool.fetchval(
        "SELECT count(*) FROM sessions WHERE token_hash = $1", users_q.hash_token(session_token)
    )
    assert stored == 1
    me = await c.get("/v1/auth/me")
    assert me.status_code == 200
    assert me.json() == r.json()["user"]


async def test_secure_cookie_can_be_turned_off_for_plain_http(env: Env) -> None:
    env.configure(session_cookie_secure=False)
    email = new_email()
    c = await env.client()
    await c.post("/v1/auth/magic-link", json={"email": email})
    r = await c.post("/v1/auth/verify", json={"token": token_of(env.email.last_link_to(email))})
    assert "Secure" not in r.headers["set-cookie"]


async def test_token_is_single_use_and_user_is_created_once(env: Env) -> None:
    email = new_email()
    c1, user1 = await env.sign_in(email)
    r = await c1.post("/v1/auth/verify", json={"token": token_of(env.email.last_link_to(email))})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "invalid_token"
    _, user2 = await env.sign_in(email)  # a second link: same account
    assert user2["id"] == user1["id"]


async def test_unknown_and_expired_tokens_are_rejected(env: Env) -> None:
    c = await env.client()
    r = await c.post("/v1/auth/verify", json={"token": "x" * 43})
    assert r.status_code == 400
    email = new_email()
    await c.post("/v1/auth/magic-link", json={"email": email})
    token = token_of(env.email.last_link_to(email))
    await env.pool.execute(
        """UPDATE magic_links SET created_at = now() - interval '1 hour',
                                  expires_at = now() - interval '1 second' WHERE token_hash = $1""",
        users_q.hash_token(token),
    )
    r = await c.post("/v1/auth/verify", json={"token": token})
    assert r.status_code == 400
    assert "cutline_session" not in c.cookies


async def test_concurrent_verifies_of_one_token_exactly_one_succeeds(env: Env) -> None:
    email = new_email()
    first = await env.client()
    await first.post("/v1/auth/magic-link", json={"email": email})
    token = token_of(env.email.last_link_to(email))
    clients = [await env.client() for _ in range(8)]
    results = await asyncio.gather(*(c.post("/v1/auth/verify", json={"token": token}) for c in clients))
    assert sorted(r.status_code for r in results) == [200] + [400] * 7
    user_id = await env.pool.fetchval("SELECT id FROM users WHERE email = $1", email)
    assert await env.pool.fetchval("SELECT count(*) FROM sessions WHERE user_id = $1", user_id) == 1


async def test_consume_is_atomic_across_two_open_transactions(env: Env) -> None:
    """Deterministic version of the race: B's consume runs while A's is uncommitted."""
    email = new_email()
    token_hash = users_q.hash_token(uuid4().hex)
    async with env.pool.acquire() as c0:
        await users_q.create_magic_link_if_allowed(
            c0,
            email=email,
            token_hash=token_hash,
            ttl_s=900,
            rate_limit=5,
            rate_window_s=900,
            global_limit=10**6,
        )
    async with env.pool.acquire() as a, env.pool.acquire() as b:
        tx_a = a.transaction()
        await tx_a.start()
        assert await users_q.consume_magic_link(a, token_hash) == email
        b_task = asyncio.create_task(users_q.consume_magic_link(b, token_hash))
        await asyncio.sleep(0.2)
        assert not b_task.done()  # blocked on A's row lock
        await tx_a.commit()
        assert await asyncio.wait_for(b_task, 5) is None


async def test_magic_link_rate_limit_per_email(env: Env) -> None:
    env.configure(magic_link_rate_limit=3)
    email, other = new_email(), new_email()
    c = await env.client()
    results = await asyncio.gather(*(c.post("/v1/auth/magic-link", json={"email": email}) for _ in range(6)))
    assert all(r.status_code == 202 for r in results)  # never reveals the limit
    assert sum(1 for m in env.email.sent if m.to == email) == 3
    assert await env.pool.fetchval("SELECT count(*) FROM magic_links WHERE email = $1", email) == 3
    await c.post("/v1/auth/magic-link", json={"email": other})
    assert env.email.last_link_to(other)


async def test_logout_revokes_the_session(env: Env) -> None:
    c, _ = await env.sign_in()
    token = c.cookies["cutline_session"]
    r = await c.post("/v1/auth/logout")
    assert r.status_code == 200
    assert 'cutline_session=""' in r.headers["set-cookie"] or "Max-Age=0" in r.headers["set-cookie"]
    replay = await env.client()
    replay.cookies.set("cutline_session", token)
    assert (await replay.get("/v1/auth/me")).status_code == 401
    revoked = await env.pool.fetchval(
        "SELECT revoked_at FROM sessions WHERE token_hash = $1", users_q.hash_token(token)
    )
    assert revoked is not None


async def test_logout_with_a_dead_session_still_clears_the_cookie(env: Env) -> None:
    c = await env.client()
    for cookie in (None, "garbage"):
        if cookie:
            c.cookies.set("cutline_session", cookie)
        r = await c.post("/v1/auth/logout")
        assert r.status_code == 200
        assert "cutline_session=" in r.headers["set-cookie"] and "Max-Age=0" in r.headers["set-cookie"]


async def test_verify_cancels_the_addresses_other_links(env: Env) -> None:
    email = new_email()
    c = await env.client()
    await c.post("/v1/auth/magic-link", json={"email": email})
    older = token_of(env.email.last_link_to(email))
    await c.post("/v1/auth/magic-link", json={"email": email})
    newer = token_of(env.email.last_link_to(email))
    assert (await c.post("/v1/auth/verify", json={"token": newer})).status_code == 200
    assert (await c.post("/v1/auth/verify", json={"token": older})).status_code == 400


async def test_magic_link_rate_limit_per_ip(env: Env) -> None:
    env.configure(magic_link_ip_rate_limit=3)
    c = await env.client()
    codes = [(await c.post("/v1/auth/magic-link", json={"email": new_email()})).status_code for _ in range(5)]
    assert codes == [202, 202, 202, 429, 429]
    assert len(env.email.sent) == 3


def test_client_ip_trusts_proxy_headers_only_when_configured() -> None:
    from starlette.requests import Request

    headers = [(b"x-forwarded-for", b"6.6.6.6, 10.0.0.1"), (b"fly-client-ip", b"1.2.3.4")]
    req = Request({"type": "http", "headers": headers, "client": ("10.9.9.9", 1)})
    assert client_ip(req, Settings(trust_proxy=False)) == "10.9.9.9"
    assert client_ip(req, Settings(trust_proxy=True)) == "1.2.3.4"
    no_fly = Request({"type": "http", "headers": headers[:1], "client": ("10.9.9.9", 1)})
    assert client_ip(no_fly, Settings(trust_proxy=True)) == "10.0.0.1"  # never the spoofable leftmost


def test_sliding_window_limiter() -> None:
    lim = SlidingWindowLimiter()
    assert [lim.allow("k", limit=2, window_s=10, now=t) for t in (0, 1, 2)] == [True, True, False]
    assert lim.allow("k", limit=2, window_s=10, now=10.5)  # the first hit has left the window
    assert lim.allow("other", limit=2, window_s=10, now=2)


async def test_magic_link_global_cap(env: Env) -> None:
    window_count = await env.pool.fetchval(
        "SELECT count(*) FROM magic_links WHERE created_at > now() - make_interval(secs => $1)",
        float(env.settings.magic_link_rate_window_s),
    )
    env.configure(magic_link_global_rate_limit=window_count + 1)
    c = await env.client()
    first, second = new_email(), new_email()
    assert (await c.post("/v1/auth/magic-link", json={"email": first})).status_code == 202
    assert (await c.post("/v1/auth/magic-link", json={"email": second})).status_code == 202
    assert [m.to for m in env.email.sent] == [first]


async def test_old_used_and_expired_links_are_purged(env: Env) -> None:
    email = new_email()
    await env.pool.executemany(
        """INSERT INTO magic_links (email, token_hash, created_at, expires_at, used_at)
           VALUES ($1, $2, now() - interval '2 hours', now() - interval '1 hour', $3)""",
        [(email, users_q.hash_token(uuid4().hex), None), (email, users_q.hash_token(uuid4().hex), None)],
    )
    async with env.pool.acquire() as conn:
        for _ in range(10):  # each purge removes a batch; other tests may have left old rows
            await users_q.create_magic_link_if_allowed(
                conn,
                email=new_email(),
                token_hash=users_q.hash_token(uuid4().hex),
                ttl_s=900,
                rate_limit=5,
                rate_window_s=900,
                global_limit=10**6,
                purge=True,
            )
    assert await env.pool.fetchval("SELECT count(*) FROM magic_links WHERE email = $1", email) == 0


async def test_no_email_provider_is_503(env: Env) -> None:
    env.app.state.email_sender = UnconfiguredEmailSender()
    c = await env.client()
    r = await c.post("/v1/auth/magic-link", json={"email": new_email()})
    assert r.status_code == 503 and r.json()["error"]["code"] == "email_unavailable"


def test_log_email_backend_is_refused_outside_local_dev() -> None:
    check_email_config(Settings())  # dev, localhost: fine
    check_email_config(Settings(env="prod", email_backend="none"))
    for bad in (Settings(env="prod"), Settings(public_base_url="https://cutline.example.com")):
        with pytest.raises(UnsafeEmailConfig):
            check_email_config(bad)
    assert isinstance(sender_for(Settings(email_backend="none")), UnconfiguredEmailSender)


async def test_api_refuses_to_start_with_an_unsafe_email_backend() -> None:
    app = create_app()
    app.state.settings = Settings(env="prod")
    with pytest.raises(UnsafeEmailConfig):
        async with app.router.lifespan_context(app):
            pass


async def test_missing_garbage_and_expired_sessions_are_401(env: Env) -> None:
    c = await env.client()
    r = await c.get("/v1/auth/me")
    assert r.status_code == 401
    assert r.json()["error"]["code"] == "unauthorized"
    c.cookies.set("cutline_session", "garbage")
    assert (await c.get("/v1/auth/me")).status_code == 401
    signed, _ = await env.sign_in()
    await env.pool.execute(
        """UPDATE sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
           WHERE token_hash = $1""",
        users_q.hash_token(signed.cookies["cutline_session"]),
    )
    assert (await signed.get("/v1/auth/me")).status_code == 401


# --- projects -------------------------------------------------------------------------


async def test_project_crud(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c, "First")
    assert p["title"] == "First" and p["media_id"] is None
    assert (await c.get(f"/v1/projects/{p['id']}")).json() == p
    r = await c.patch(f"/v1/projects/{p['id']}", json={"title": "Renamed"})
    assert r.status_code == 200 and r.json()["title"] == "Renamed"
    assert (await c.patch(f"/v1/projects/{p['id']}", json={})).json()["title"] == "Renamed"
    assert (await c.delete(f"/v1/projects/{p['id']}")).status_code == 204
    assert (await c.get(f"/v1/projects/{p['id']}")).status_code == 404
    assert (await c.delete(f"/v1/projects/{p['id']}")).status_code == 404


async def test_project_list_is_paged_newest_first_and_only_mine(env: Env) -> None:
    c, _ = await env.sign_in()
    other, _ = await env.sign_in()
    await new_project(other, "Not mine")
    made = [await new_project(c, f"P{i}") for i in range(5)]
    seen: list[str] = []
    cursor: str | None = None
    while True:
        params: dict[str, Any] = {"limit": 2, **({"cursor": cursor} if cursor else {})}
        r = await c.get("/v1/projects", params=params)
        assert r.status_code == 200, r.text
        seen += [p["id"] for p in r.json()["items"]]
        cursor = r.json()["next_cursor"]
        if cursor is None:
            break
    assert seen == [p["id"] for p in reversed(made)]
    assert (await c.get("/v1/projects", params={"cursor": "not-a-cursor"})).status_code == 400


async def test_delete_project_removes_its_stored_objects(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    media_id, r = await upload(env, c, p["id"], b"abc")
    assert r.status_code == 200
    assert len(env.storage.objects) == 1
    assert (await c.delete(f"/v1/projects/{p['id']}")).status_code == 204
    assert env.storage.objects == {}
    assert await env.pool.fetchval("SELECT count(*) FROM media WHERE id = $1", UUID(media_id)) == 0


# --- media upload ---------------------------------------------------------------------


async def test_upload_init_validates_size_and_mime_from_settings(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    env.configure(max_upload_bytes=100, allowed_upload_mimes=["audio/mpeg"])
    r = await init_upload(c, p["id"], size=101)
    assert r.status_code == 413
    r = await init_upload(c, p["id"], size=10, mime="video/mp4")
    assert r.status_code == 415
    r = await init_upload(c, p["id"], size=10, mime="text/html")
    assert r.status_code == 422  # not in the contract at all
    assert env.storage.uploads == {}


async def test_upload_init_generates_the_key_on_the_server(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    env.configure(upload_part_size_bytes=5 * MiB)
    r = await init_upload(c, p["id"], size=12 * MiB)
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["part_count"] == 3 and body["part_size_bytes"] == 5 * MiB
    row = await env.pool.fetchrow("SELECT * FROM media WHERE id = $1", UUID(body["media_id"]))
    assert row is not None
    assert row["state"] == "uploading"
    assert row["upload_id"] == body["upload_id"]
    prefix, project, ident = row["storage_key"].split("/")
    assert prefix == "media" and project == p["id"] and UUID(ident)
    assert "passwd" not in row["storage_key"]
    assert row["original_filename"] == "../../etc/passwd.mp3"  # kept as data only
    project_now = (await c.get(f"/v1/projects/{p['id']}")).json()
    assert project_now["media_id"] == body["media_id"] and project_now["media_state"] == "uploading"


async def test_part_urls(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=10)).json()
    r = await c.post(f"/v1/media/{init['media_id']}/upload/parts", json={"part_numbers": [1, 1]})
    assert r.status_code == 200
    assert [x["part_number"] for x in r.json()["parts"]] == [1]
    assert init["upload_id"] in r.json()["parts"][0]["url"]
    r = await c.post(f"/v1/media/{init['media_id']}/upload/parts", json={"part_numbers": [2]})
    assert r.status_code == 400


async def test_complete_marks_uploaded_and_enqueues_probe_in_one_transaction(env: Env) -> None:
    c, user = await env.sign_in()
    p = await new_project(c)
    env.configure(upload_part_size_bytes=4)
    media_id, r = await upload(env, c, p["id"], b"0123456789")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["media"]["state"] == "uploaded" and body["media"]["size_bytes"] == 10
    assert body["media"]["playback_url"]
    assert env.storage.objects[await key_of(env, media_id)][0] == b"0123456789"

    [job] = env.queue.jobs
    assert job["kind"] == "probe"
    assert job["payload"] == {"media_id": media_id}
    assert job["project_id"] == UUID(p["id"])
    assert job["dedupe_key"] == f"probe:{media_id}"
    assert body["job_id"] == str(job["job_id"])
    [event] = env.queue.events
    assert event["user_id"] == UUID(user["id"])
    assert event["event"].root.type == "media"
    assert event["event"].root.media.id == UUID(media_id) and event["event"].root.media.state == "uploaded"
    assert event["event"].root.media.playback_url is None  # events carry ids and states, not URLs
    assert job["in_transaction"] and event["in_transaction"] and job["conn"] == event["conn"]


async def key_of(env: Env, media_id: str) -> str:
    key: str = await env.pool.fetchval("SELECT storage_key FROM media WHERE id = $1", UUID(media_id))
    return key


async def test_a_failure_after_enqueue_rolls_everything_back(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    env.queue.fail_publish = True
    with pytest.raises(RuntimeError, match="publish failed"):
        await upload(env, c, p["id"], b"abc")
    [job] = env.queue.jobs
    assert await env.pool.fetchval("SELECT count(*) FROM jobs WHERE id = $1", job["job_id"]) == 0
    row = await env.pool.fetchrow("SELECT id, state, error FROM media WHERE project_id = $1", UUID(p["id"]))
    assert row is not None
    assert row["state"] == "uploading" and row["error"] is None  # claim given back

    # The retry: S3 already completed the upload (its id is gone), the object is kept.
    env.queue.fail_publish = False
    key = await key_of(env, str(row["id"]))
    r = await c.post(
        f"/v1/media/{row['id']}/upload/complete", json={"parts": [{"part_number": 1, "etag": "etag-1-3"}]}
    )
    assert r.status_code == 200, r.text
    assert r.json()["media"]["state"] == "uploaded"
    assert env.storage.objects[key][0] == b"abc"


async def test_complete_rejects_an_object_over_the_real_limit(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    env.configure(max_upload_bytes=5)
    init = (await init_upload(c, p["id"], size=5)).json()  # declares 5, uploads 9
    etag = env.storage.put_part(init["upload_id"], 1, b"123456789")
    r = await c.post(
        f"/v1/media/{init['media_id']}/upload/complete", json={"parts": [{"part_number": 1, "etag": etag}]}
    )
    assert r.status_code == 413
    assert env.storage.objects == {}
    media = (await c.get(f"/v1/media/{init['media_id']}")).json()
    assert media["state"] == "failed" and media["error"] and media["playback_url"] is None
    assert env.queue.jobs == [] and env.queue.events == []


async def test_complete_with_bad_parts_fails_the_media(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"])).json()
    url = f"/v1/media/{init['media_id']}/upload/complete"
    dup = {"parts": [{"part_number": 1, "etag": "a"}, {"part_number": 1, "etag": "a"}]}
    assert (await c.post(url, json=dup)).status_code == 400
    assert (await c.get(f"/v1/media/{init['media_id']}")).json()["state"] == "uploading"
    r = await c.post(url, json={"parts": [{"part_number": 1, "etag": "never-uploaded"}]})
    assert r.status_code == 400 and r.json()["error"]["code"] == "upload_incomplete"
    assert (await c.get(f"/v1/media/{init['media_id']}")).json()["state"] == "failed"
    assert (await c.post(url, json={"parts": [{"part_number": 1, "etag": "x"}]})).status_code == 409


async def test_concurrent_completes_exactly_one_succeeds(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=3)).json()
    etag = env.storage.put_part(init["upload_id"], 1, b"abc")
    body = {"parts": [{"part_number": 1, "etag": etag}]}
    results = await asyncio.gather(
        *(c.post(f"/v1/media/{init['media_id']}/upload/complete", json=body) for _ in range(4))
    )
    assert sorted(r.status_code for r in results) == [200, 409, 409, 409]
    assert len(env.queue.jobs) == 1
    assert (await c.get(f"/v1/media/{init['media_id']}")).json()["state"] == "uploaded"


async def test_failed_or_abandoned_media_can_be_replaced_but_uploaded_cannot(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    first = (await init_upload(c, p["id"])).json()
    second = await init_upload(c, p["id"])  # abandoned upload: replaced
    assert second.status_code == 201
    assert first["upload_id"] not in env.storage.uploads
    assert (await c.get(f"/v1/media/{first['media_id']}")).status_code == 404
    await env.pool.execute("DELETE FROM media WHERE project_id = $1", UUID(p["id"]))
    _, r = await upload(env, c, p["id"], b"abc")
    assert r.status_code == 200
    r = await init_upload(c, p["id"])
    assert r.status_code == 409 and r.json()["error"]["code"] == "media_exists"


async def test_concurrent_inits_leave_one_media(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    results = await asyncio.gather(*(init_upload(c, p["id"]) for _ in range(4)))
    assert all(r.status_code in (201, 409) for r in results)
    assert await env.pool.fetchval("SELECT count(*) FROM media WHERE project_id = $1", UUID(p["id"])) == 1
    # Every multipart upload but the surviving one was aborted.
    assert len(env.storage.uploads) == 1


async def test_upload_expires(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"])).json()
    env.configure(upload_expires_s=0)
    r = await c.post(f"/v1/media/{init['media_id']}/upload/parts", json={"part_numbers": [1]})
    assert r.status_code == 409 and r.json()["error"]["code"] == "upload_expired"


async def test_transcript_get(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"])).json()
    r = await c.get(f"/v1/media/{init['media_id']}/transcript")
    assert r.status_code == 404 and r.json()["error"]["code"] == "no_transcript"

    p2 = await new_project(c)
    await seed_transcript(env.pool, p2["id"], WORDS, 2000)
    media_id = (await c.get(f"/v1/projects/{p2['id']}")).json()["media_id"]
    r = await c.get(f"/v1/media/{media_id}/transcript")
    assert r.status_code == 200, r.text
    t = r.json()
    assert t["version"] == 1 and t["model"] == "small.en"
    assert [(w["index"], w["text"], w["start_ms"], w["end_ms"]) for w in t["words"]] == [
        (i, *w) for i, w in enumerate(WORDS)
    ]
    media = (await c.get(f"/v1/media/{media_id}")).json()
    assert media["state"] == "ready" and media["duration_ms"] == 2000 and media["playback_url"]


class GatedStorage(InMemoryStorage):
    """InMemoryStorage whose create_multipart_upload / head can be paused mid-call."""

    def __init__(self) -> None:
        super().__init__()
        self.gate: str | None = None  # the method to pause in
        self.reached = asyncio.Event()
        self.release = asyncio.Event()

    async def _maybe_wait(self, name: str) -> None:
        if self.gate == name:
            self.gate = None
            self.reached.set()
            await asyncio.wait_for(self.release.wait(), 10)

    async def create_multipart_upload(self, key: str, *, content_type: str) -> str:
        await self._maybe_wait("create_multipart_upload")
        return await super().create_multipart_upload(key, content_type=content_type)

    async def head(self, key: str) -> Any:
        await self._maybe_wait("head")
        return await super().head(key)


def in_use(pool: asyncpg.Pool) -> int:
    return pool.get_size() - pool.get_idle_size()


@pytest.fixture
def gated(env: Env) -> GatedStorage:
    storage = GatedStorage()
    env.storage = env.app.state.storage = storage
    return storage


async def test_no_connection_is_held_during_s3_calls(env: Env, gated: GatedStorage) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    gated.gate = "create_multipart_upload"
    task = asyncio.create_task(init_upload(c, p["id"], size=3))
    await asyncio.wait_for(gated.reached.wait(), 5)
    assert in_use(env.pool) == 0
    gated.release.set()
    init = (await task).json()

    etag = gated.put_part(init["upload_id"], 1, b"abc")
    gated.gate, gated.reached, gated.release = "head", asyncio.Event(), asyncio.Event()
    task = asyncio.create_task(
        c.post(
            f"/v1/media/{init['media_id']}/upload/complete",
            json={"parts": [{"part_number": 1, "etag": etag}]},
        )
    )
    await asyncio.wait_for(gated.reached.wait(), 5)
    assert in_use(env.pool) == 0
    # Meanwhile the claim keeps a second completion (and a replacing init) out.
    again = await c.post(
        f"/v1/media/{init['media_id']}/upload/complete", json={"parts": [{"part_number": 1, "etag": etag}]}
    )
    assert again.status_code == 409 and again.json()["error"]["code"] == "upload_completing"
    assert (await init_upload(c, p["id"])).json()["error"]["code"] == "upload_completing"
    assert (await c.get(f"/v1/media/{init['media_id']}")).json()["error"] is None  # marker stays internal
    gated.release.set()
    assert (await task).status_code == 200


@pytest.mark.parametrize("what", ["aborted", "taken_over"])
async def test_complete_that_lost_its_claim_mid_s3(env: Env, gated: GatedStorage, what: str) -> None:
    """Aborted while we were in S3: our object is nobody's, delete it (404). Taken over by
    another request for the same upload: the object is its result too, leave it (409)."""
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=3)).json()
    media_id = UUID(init["media_id"])
    key = await key_of(env, init["media_id"])
    etag = gated.put_part(init["upload_id"], 1, b"abc")
    gated.gate = "head"
    task = asyncio.create_task(
        c.post(f"/v1/media/{media_id}/upload/complete", json={"parts": [{"part_number": 1, "etag": etag}]})
    )
    await asyncio.wait_for(gated.reached.wait(), 5)
    if what == "aborted":  # e.g. DELETE .../upload after the claim went stale
        await env.pool.execute("DELETE FROM media WHERE id = $1", media_id)
    else:
        await env.pool.execute("UPDATE media SET claim_token = 'someone-else' WHERE id = $1", media_id)
    gated.release.set()
    r = await asyncio.wait_for(task, 10)
    if what == "aborted":
        assert r.status_code == 404 and r.json()["error"]["code"] == "not_found", r.text
        assert key not in gated.objects
    else:
        assert r.status_code == 409 and r.json()["error"]["code"] == "upload_completing", r.text
        assert key in gated.objects
        row = await env.pool.fetchrow("SELECT state, claim_token FROM media WHERE id = $1", media_id)
        assert row is not None and tuple(row) == ("completing", "someone-else")
    assert env.queue.jobs == []


async def test_delete_racing_complete_does_not_deadlock(env: Env, gated: GatedStorage) -> None:
    """delete_project's order is project then media. Complete used to lock the media row and
    then need the project (for the jobs FK) while the delete held it: a deadlock (500)."""
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=3)).json()
    etag = gated.put_part(init["upload_id"], 1, b"abc")
    gated.gate = "head"
    task = asyncio.create_task(
        c.post(
            f"/v1/media/{init['media_id']}/upload/complete",
            json={"parts": [{"part_number": 1, "etag": etag}]},
        )
    )
    await asyncio.wait_for(gated.reached.wait(), 5)
    async with env.pool.acquire() as deleter:
        tx = deleter.transaction()
        await tx.start()
        await deleter.execute("SELECT 1 FROM projects WHERE id = $1 FOR UPDATE", UUID(p["id"]))
        gated.release.set()
        await asyncio.sleep(0.3)  # complete now waits for the project
        assert not task.done()
        await deleter.execute("DELETE FROM projects WHERE id = $1", UUID(p["id"]))
        await tx.commit()
    r = await asyncio.wait_for(task, 10)
    assert r.status_code == 404, r.text
    assert gated.objects == {}  # the object finished after the delete's cleanup is removed too
    assert env.queue.jobs == []


async def test_delete_and_complete_race_never_500(env: Env) -> None:
    for _ in range(5):
        c, _ = await env.sign_in()
        p = await new_project(c)
        init = (await init_upload(c, p["id"], size=3)).json()
        etag = env.storage.put_part(init["upload_id"], 1, b"abc")
        done, deleted = await asyncio.gather(
            c.post(
                f"/v1/media/{init['media_id']}/upload/complete",
                json={"parts": [{"part_number": 1, "etag": etag}]},
            ),
            c.delete(f"/v1/projects/{p['id']}"),
        )
        assert done.status_code in (200, 404, 409), done.text
        assert deleted.status_code == 204


async def test_complete_after_the_upload_expired(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=3)).json()
    etag = env.storage.put_part(init["upload_id"], 1, b"abc")
    env.configure(upload_expires_s=0)
    r = await c.post(
        f"/v1/media/{init['media_id']}/upload/complete", json={"parts": [{"part_number": 1, "etag": etag}]}
    )
    assert r.status_code == 409 and r.json()["error"]["code"] == "upload_expired"
    assert env.queue.jobs == []


async def test_failed_media_with_saved_edits_is_not_replaced(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    assert (await c.put(f"/v1/projects/{p['id']}/edit", json=save_body(0))).status_code == 200
    await env.pool.execute("UPDATE media SET state = 'failed' WHERE project_id = $1", UUID(p["id"]))
    r = await init_upload(c, p["id"])
    assert r.status_code == 409 and r.json()["error"]["code"] == "media_has_edits"
    assert env.storage.uploads == {}  # the multipart upload it started was aborted


async def test_replacing_media_deletes_its_peaks(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"])).json()
    await env.storage.put_bytes("peaks/old", b"p", content_type="application/octet-stream")
    await env.pool.execute(
        "UPDATE media SET state = 'failed', peaks_key = 'peaks/old' WHERE id = $1", UUID(init["media_id"])
    )
    assert (await init_upload(c, p["id"])).status_code == 201
    assert "peaks/old" not in env.storage.objects


async def test_completing_is_a_real_state_and_a_stale_claim_is_taken_over(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=3)).json()
    media_id = UUID(init["media_id"])
    etag = env.storage.put_part(init["upload_id"], 1, b"abc")
    # A request claimed the completion and died (its claim is older than the TTL).
    await env.pool.execute(
        "UPDATE media SET state = 'completing', claim_token = 'dead-request' WHERE id = $1", media_id
    )
    media = (await c.get(f"/v1/media/{media_id}")).json()
    assert media["state"] == "completing" and media["error"] is None
    url = f"/v1/media/{media_id}/upload/complete"
    body = {"parts": [{"part_number": 1, "etag": etag}]}
    assert (await c.post(url, json=body)).status_code == 409  # the claim is still fresh

    env.configure(upload_complete_claim_ttl_s=0)
    r = await c.post(url, json=body)
    assert r.status_code == 200, r.text
    row = await env.pool.fetchrow("SELECT state, claim_token FROM media WHERE id = $1", media_id)
    assert row is not None
    assert (row["state"], row["claim_token"]) == ("uploaded", None)
    # The dead request can no longer move the row: its token is gone.
    async with env.pool.acquire() as conn:
        assert (
            await media_q.mark_uploaded(conn, media_id=media_id, size_bytes=3, token="dead-request") is None
        )


async def test_part_count_uses_the_part_size_stored_at_init(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    env.configure(upload_part_size_bytes=5 * MiB)
    init = (await init_upload(c, p["id"], size=12 * MiB)).json()
    assert (init["part_size_bytes"], init["part_count"]) == (5 * MiB, 3)
    stored = await env.pool.fetchval(
        "SELECT part_size_bytes FROM media WHERE id = $1", UUID(init["media_id"])
    )
    assert stored == 5 * MiB
    env.configure(upload_part_size_bytes=16 * MiB)  # a deploy changes the setting mid-upload
    r = await c.post(f"/v1/media/{init['media_id']}/upload/parts", json={"part_numbers": [3]})
    assert r.status_code == 200, r.text  # still 3 parts, not 1


async def test_abort_an_upload_then_start_over(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=3)).json()
    env.storage.put_part(init["upload_id"], 1, b"abc")
    r = await c.delete(f"/v1/media/{init['media_id']}/upload")
    assert r.status_code == 204, r.text
    assert init["upload_id"] not in env.storage.uploads  # the multipart upload was aborted
    assert await env.pool.fetchval("SELECT count(*) FROM media WHERE project_id = $1", UUID(p["id"])) == 0
    assert (await c.get(f"/v1/media/{init['media_id']}")).status_code == 404
    assert (await c.delete(f"/v1/media/{init['media_id']}/upload")).status_code == 404
    # Start over: a new init works.
    _, r = await upload(env, c, p["id"], b"xyz")
    assert r.status_code == 200, r.text


async def test_abort_a_failed_upload_deletes_its_object(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    media_id, r = await upload(env, c, p["id"], b"abc")
    assert r.status_code == 200, r.text
    key = await key_of(env, media_id)
    await env.pool.execute("UPDATE media SET state = 'failed', error = 'bad' WHERE id = $1", UUID(media_id))
    assert key in env.storage.objects
    assert (await c.delete(f"/v1/media/{media_id}/upload")).status_code == 204
    assert key not in env.storage.objects


@pytest.mark.parametrize("state", ["completing", "uploaded", "probing", "transcribing", "ready"])
async def test_abort_refuses_media_past_uploading(env: Env, state: str) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=3)).json()
    await env.pool.execute(
        """UPDATE media SET state = $2, duration_ms = 1000,
                            claim_token = CASE WHEN $2 = 'completing' THEN 't' END
           WHERE id = $1""",
        UUID(init["media_id"]),
        state,
    )
    r = await c.delete(f"/v1/media/{init['media_id']}/upload")
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == ("upload_completing" if state == "completing" else "upload_finished")
    assert await env.pool.fetchval("SELECT state FROM media WHERE id = $1", UUID(init["media_id"])) == state


async def test_abort_takes_over_a_stale_completing_claim(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    init = (await init_upload(c, p["id"], size=3)).json()
    await env.pool.execute(
        "UPDATE media SET state = 'completing', claim_token = 'dead' WHERE id = $1", UUID(init["media_id"])
    )
    env.configure(upload_complete_claim_ttl_s=0)
    assert (await c.delete(f"/v1/media/{init['media_id']}/upload")).status_code == 204


async def test_abort_keeps_media_with_saved_edits(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    assert (await c.put(f"/v1/projects/{p['id']}/edit", json=save_body(0))).status_code == 200
    await env.pool.execute("UPDATE media SET state = 'failed' WHERE project_id = $1", UUID(p["id"]))
    media_id = (await c.get(f"/v1/projects/{p['id']}")).json()["media_id"]
    r = await c.delete(f"/v1/media/{media_id}/upload")
    assert r.status_code == 409 and r.json()["error"]["code"] == "media_has_edits"


async def test_transcript_of_someone_elses_media_is_404(env: Env) -> None:
    a, _ = await env.sign_in()
    b, _ = await env.sign_in()
    p = await new_project(a)
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    media_id = (await a.get(f"/v1/projects/{p['id']}")).json()["media_id"]
    assert (await a.get(f"/v1/media/{media_id}/transcript")).status_code == 200
    for url in (f"/v1/media/{media_id}/transcript", f"/v1/media/{media_id}"):
        r = await b.get(url)
        assert r.status_code == 404 and r.json()["error"]["code"] == "not_found"
        assert "hello" not in r.text


# --- shared plumbing ------------------------------------------------------------------


@pytest.mark.parametrize(
    ("exc", "status"),
    [
        (asyncpg.DeadlockDetectedError("deadlock detected"), 409),
        (asyncpg.SerializationError("could not serialize"), 409),
        (asyncpg.ForeignKeyViolationError("gone"), 404),
    ],
)
async def test_db_error_guard_maps_lost_races(exc: Exception, status: int) -> None:
    app = FastAPI()
    install_error_handlers(app)
    router = APIRouter(dependencies=[DbErrorGuard])

    @router.get("/boom")
    async def boom() -> None:
        raise exc

    app.include_router(router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        r = await c.get("/boom")
    assert r.status_code == status
    assert r.json()["error"]["code"] in ("conflict", "not_found")


async def test_the_app_enforces_max_request_body_bytes() -> None:
    app = create_app(Settings(max_request_body_bytes=200))  # no lifespan: refused before routing
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://t") as c:
        r = await c.post("/v1/auth/magic-link", json={"email": "a@example.com", "pad": "x" * 500})
    assert r.status_code == 413
    assert r.json() == {"error": {"code": "body_too_large", "message": "The request body is too large"}}


async def test_body_size_limit_middleware() -> None:
    app = FastAPI()

    @app.post("/echo")
    async def echo(body: dict[str, Any]) -> dict[str, Any]:
        return body

    app.add_middleware(BodySizeLimit, max_bytes=100)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        assert (await c.post("/echo", json={"a": "x" * 10})).status_code == 200
        r = await c.post("/echo", json={"a": "x" * 200})
        assert r.status_code == 413 and r.json()["error"]["code"] == "body_too_large"

        async def chunks() -> Any:  # streamed, no Content-Length
            for _ in range(10):
                yield b"x" * 50

        r = await c.post("/echo", content=chunks(), headers={"content-type": "application/json"})
        assert r.status_code == 413


# --- edits ----------------------------------------------------------------------------


def save_body(base: int, cuts: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {"base_revision": base, "base_transcript_version": 1, "cuts": cuts or []}


async def test_edit_starts_at_revision_zero(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    r = await c.get(f"/v1/projects/{p['id']}/edit")
    assert r.json() == {
        "project_id": p["id"],
        "revision": 0,
        "base_transcript_version": None,
        "transcript_id": None,
        "cuts": [],
        "created_at": None,
    }


async def test_edit_needs_an_existing_transcript_version(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    r = await c.put(f"/v1/projects/{p['id']}/edit", json=save_body(0))
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_transcript_version"
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    r = await c.put(f"/v1/projects/{p['id']}/edit", json={**save_body(0), "base_transcript_version": 2})
    assert r.status_code == 400


async def test_edit_save_is_append_only_and_stale_revision_is_409(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    url = f"/v1/projects/{p['id']}/edit"
    cut = {"kind": "words", "start_word": 1, "end_word": 2}
    r = await c.put(url, json=save_body(0, [cut]))
    assert r.status_code == 200, r.text
    assert r.json()["revision"] == 1 and r.json()["cuts"] == [cut]

    stale = await c.put(url, json=save_body(0))
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "stale_revision"
    assert stale.json()["current"]["revision"] == 1 and stale.json()["current"]["cuts"] == [cut]

    pause = {"kind": "pause", "gap": 2, "start_ms": 850, "end_ms": 950}
    r = await c.put(url, json=save_body(1, [cut, pause]))
    assert r.status_code == 200 and r.json()["revision"] == 2
    assert (await c.get(url)).json()["revision"] == 2
    assert (await c.put(url, json=save_body(5))).status_code == 409  # ahead is stale too
    rows = await env.pool.fetch(
        "SELECT revision, cuts FROM edits WHERE project_id = $1 ORDER BY revision", UUID(p["id"])
    )
    assert [r["revision"] for r in rows] == [1, 2]
    assert json.loads(rows[0]["cuts"]) == [cut]
    # Each saved revision is pinned to the exact transcript its word indices refer to.
    tid = await env.pool.fetchval(
        "SELECT t.id FROM transcripts t JOIN media m ON m.id = t.media_id WHERE m.project_id = $1",
        UUID(p["id"]),
    )
    pinned = await env.pool.fetch("SELECT transcript_id FROM edits WHERE project_id = $1", UUID(p["id"]))
    assert {r["transcript_id"] for r in pinned} == {tid}
    assert r.json()["transcript_id"] == str(tid)


async def test_out_of_range_cuts_are_kept_as_sent(env: Env) -> None:
    """The timeline clamps sloppy cuts (docs/timeline.md), so they are valid edits."""
    c, _ = await env.sign_in()
    p = await new_project(c)
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    cuts = [
        {"kind": "words", "start_word": 2, "end_word": 99},
        {"kind": "words", "start_word": 1, "end_word": 1},
        {"kind": "pause", "gap": 50, "start_ms": 0, "end_ms": 10},
    ]
    r = await c.put(f"/v1/projects/{p['id']}/edit", json=save_body(0, cuts))
    assert r.status_code == 200, r.text
    assert r.json()["cuts"] == cuts


async def test_edit_rejects_malformed_cuts(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    bad = [{"kind": "words", "start_word": 1.5, "end_word": 2}]
    assert (await c.put(f"/v1/projects/{p['id']}/edit", json=save_body(0, bad))).status_code == 422


async def test_concurrent_saves_of_one_revision_exactly_one_wins(env: Env) -> None:
    c, _ = await env.sign_in()
    p = await new_project(c)
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    tabs = [await env.client() for _ in range(8)]
    for tab in tabs:
        tab.cookies.set("cutline_session", c.cookies["cutline_session"])
    results = await asyncio.gather(
        *(
            tab.put(
                f"/v1/projects/{p['id']}/edit",
                json=save_body(0, [{"kind": "words", "start_word": i % 3, "end_word": i % 3 + 1}]),
            )
            for i, tab in enumerate(tabs)
        )
    )
    codes = sorted(r.status_code for r in results)
    assert codes == [200] + [409] * 7, codes
    [winner] = [r.json() for r in results if r.status_code == 200]
    for loser in (r.json() for r in results if r.status_code == 409):
        assert loser["current"] == winner
    assert await env.pool.fetchval("SELECT count(*) FROM edits WHERE project_id = $1", UUID(p["id"])) == 1


async def test_insert_revision_race_on_two_open_transactions(env: Env) -> None:
    """Deterministic version: B inserts the same revision while A's insert is uncommitted."""
    c, _ = await env.sign_in()
    p = await new_project(c)
    pid = UUID(p["id"])
    await seed_transcript(env.pool, p["id"], WORDS, 2000)
    tid = await env.pool.fetchval(
        "SELECT t.id FROM transcripts t JOIN media m ON m.id = t.media_id WHERE m.project_id = $1", pid
    )
    kw: dict[str, Any] = {
        "project_id": pid,
        "revision": 1,
        "base_transcript_version": 1,
        "transcript_id": tid,
    }
    async with env.pool.acquire() as a, env.pool.acquire() as b:
        tx_a = a.transaction()
        await tx_a.start()
        won = await edits_q.insert_revision(a, cuts=[], **kw)
        assert won is not None
        b_task = asyncio.create_task(edits_q.insert_revision(b, cuts=[], **kw))
        await asyncio.sleep(0.2)
        assert not b_task.done()  # waiting on A's uncommitted key
        await tx_a.commit()
        assert await asyncio.wait_for(b_task, 5) is None


# --- C8: every authed route checks ownership --------------------------------------------


@dataclass(frozen=True)
class Owned:
    """User A's resources, and a client for user B."""

    a: httpx.AsyncClient
    b: httpx.AsyncClient
    ids: dict[str, str]


Body = Callable[[Owned], Awaitable[dict[str, Any] | None]]


async def _no_body(_: Owned) -> None:
    return None


def _json(value: dict[str, Any]) -> Body:
    async def body(_: Owned) -> dict[str, Any]:
        return value

    return body


async def _export_id_body(owned: Owned) -> dict[str, Any]:
    return {"export_id": owned.ids["export_id"]}


def _needs_export(path: str) -> bool:
    return "export" in path or "share-link" in path


async def seed_export_and_link(pool: asyncpg.Pool, project_id: str) -> dict[str, str]:
    """Revision 1 of the edit, a ready m4a export of it and a share link (Track I's routes)."""
    pid = UUID(project_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute(
            "INSERT INTO edits (project_id, revision, base_transcript_version) VALUES ($1, 1, 1)", pid
        )
        export_id = uuid4()
        prefix = f"exports/{pid}/{export_id}/"
        await conn.execute(
            """INSERT INTO exports (id, project_id, revision, format, state, storage_key, vtt_key,
                                    duration_ms, size_bytes)
               VALUES ($1, $2, 1, 'm4a', 'ready', $3, $4, 1000, 10)""",
            export_id,
            pid,
            prefix + "media.m4a",
            prefix + "edit.vtt",
        )
        link_id = await conn.fetchval(
            """INSERT INTO share_links (project_id, export_id, revision, token)
               VALUES ($1, $2, 1, $3) RETURNING id""",
            pid,
            export_id,
            uuid4().hex,
        )
    return {"export_id": str(export_id), "share_link_id": str(link_id)}


# Every authed route that addresses one resource: (method, path) -> request body.
# B calls it with A's ids and must get 404 not_found, exactly as for a missing id.
OWNERSHIP_CASES: dict[tuple[str, str], Body] = {
    ("GET", "/v1/projects/{project_id}"): _no_body,
    ("PATCH", "/v1/projects/{project_id}"): _json({"title": "Stolen"}),
    ("DELETE", "/v1/projects/{project_id}"): _no_body,
    ("POST", "/v1/projects/{project_id}/media"): _json(
        {"filename": "x.mp3", "size_bytes": 10, "mime": "audio/mpeg"}
    ),
    ("POST", "/v1/media/{media_id}/upload/parts"): _json({"part_numbers": [1]}),
    ("POST", "/v1/media/{media_id}/upload/complete"): _json({"parts": [{"part_number": 1, "etag": "e"}]}),
    ("GET", "/v1/media/{media_id}"): _no_body,
    ("DELETE", "/v1/media/{media_id}/upload"): _no_body,
    ("GET", "/v1/media/{media_id}/transcript"): _no_body,
    ("GET", "/v1/projects/{project_id}/edit"): _no_body,
    ("PUT", "/v1/projects/{project_id}/edit"): _json(save_body(0)),
    # Track I (export and share). These paths get a seeded ready export and share link.
    ("POST", "/v1/projects/{project_id}/exports"): _json({"revision": 1, "format": "m4a"}),
    ("GET", "/v1/projects/{project_id}/exports"): _no_body,
    ("GET", "/v1/exports/{export_id}"): _no_body,
    ("GET", "/v1/exports/{export_id}/download"): _no_body,
    ("POST", "/v1/projects/{project_id}/share-links"): _export_id_body,
    ("GET", "/v1/projects/{project_id}/share-links"): _no_body,
    ("POST", "/v1/share-links/{share_link_id}/revoke"): _no_body,
}

# Authed routes with no foreign resource to reach: they act on the caller themselves.
SELF_ONLY: dict[tuple[str, str], str] = {
    ("GET", "/v1/auth/me"): "returns the caller",
    ("GET", "/v1/projects"): "lists only the caller's projects (test_project_list_is_paged_...)",
    ("POST", "/v1/projects"): "creates a project owned by the caller",
}

# Authed routes other tracks own. Each track adds the ownership tests for its routes.
OTHER_TRACKS: dict[tuple[str, str], str] = {
    ("GET", "/v1/jobs/{job_id}"): "Track B (job queue)",
    ("GET", "/v1/events"): "Track B (job queue): streams only the caller's events",
}


def _needs_auth(dependant: Dependant) -> bool:
    return any(d.call is current_user or _needs_auth(d) for d in dependant.dependencies)


# Routes that need no session. Anything else under /v1 must depend on current_user.
PUBLIC: set[tuple[str, str]] = {
    ("POST", "/v1/auth/magic-link"),
    ("POST", "/v1/auth/verify"),
    ("POST", "/v1/auth/logout"),  # revokes whatever session the cookie names, clears the cookie
    ("GET", "/v1/public/share/{token}"),  # Track I: a revoked or unknown token is 404
}


def _all_routes() -> dict[tuple[str, str], bool]:
    """Every (method, path) the app serves, and whether it needs a session."""
    out: dict[tuple[str, str], bool] = {}
    for ctx in iter_route_contexts(create_app().routes):
        route = ctx.original_route
        if isinstance(route, APIRoute) and ctx.path is not None:
            for method in ctx.methods or ():
                out[(method, ctx.path)] = _needs_auth(route.dependant)
    return out


def _authed_routes() -> set[tuple[str, str]]:
    return {key for key, authed in _all_routes().items() if authed}


def test_every_authed_route_has_an_ownership_test() -> None:
    routes = _all_routes()
    assert len(routes) > 20  # the walk really found the routers
    authed = _authed_routes()
    covered = set(OWNERSHIP_CASES) | set(SELF_ONLY) | set(OTHER_TRACKS)
    assert authed - covered == set(), "authed routes with no ownership test (C8)"
    assert covered - authed == set(), "ownership entries for routes that don't exist or aren't authed"
    assert not set(OWNERSHIP_CASES) & (set(SELF_ONLY) | set(OTHER_TRACKS))
    unauthed_v1 = {k for k, authed in routes.items() if not authed and k[1].startswith("/v1/")}
    assert unauthed_v1 == PUBLIC, "a /v1 route without a session check that isn't listed as public"


@pytest.mark.parametrize(("method", "path"), sorted(_authed_routes()))
async def test_authed_route_without_a_session_is_401(env: Env, method: str, path: str) -> None:
    c = await env.client()
    url = path.format(
        **{k: str(uuid4()) for k in ("project_id", "media_id", "job_id", "export_id", "share_link_id")}
    )
    r = await c.request(method, url)
    assert r.status_code == 401, r.text


@pytest.fixture
async def owned(env: Env) -> Owned:
    a, _ = await env.sign_in()
    b, _ = await env.sign_in()
    p = await new_project(a, "A's")
    init = (await init_upload(a, p["id"])).json()
    return Owned(a=a, b=b, ids={"project_id": p["id"], "media_id": init["media_id"]})


@pytest.mark.parametrize(("method", "path"), sorted(OWNERSHIP_CASES))
async def test_other_users_resource_is_404(env: Env, owned: Owned, method: str, path: str) -> None:
    if _needs_export(path):
        owned.ids.update(await seed_export_and_link(env.pool, owned.ids["project_id"]))
    url = path.format(**owned.ids)
    body = await OWNERSHIP_CASES[(method, path)](owned)
    before = await snapshot(env, owned)

    r = await owned.b.request(method, url, json=body)
    assert r.status_code == 404, r.text
    assert r.json()["error"]["code"] == "not_found"
    assert await snapshot(env, owned) == before, "B's request changed A's data"
    assert env.queue.jobs == [] and env.queue.events == []

    # The same request from A reaches the resource (whatever the outcome), so the 404 above
    # really came from the ownership check.
    r = await owned.a.request(method, url, json=body)
    assert r.status_code < 500
    assert r.status_code != 404 or r.json()["error"]["code"] != "not_found", r.text


async def snapshot(env: Env, owned: Owned) -> tuple[Any, ...]:
    pid = UUID(owned.ids["project_id"])
    project = await env.pool.fetchrow("SELECT title, updated_at FROM projects WHERE id = $1", pid)
    media = await env.pool.fetch(
        "SELECT id, state, upload_id, error, updated_at FROM media WHERE project_id = $1", pid
    )
    edits = await env.pool.fetchval("SELECT count(*) FROM edits WHERE project_id = $1", pid)
    exports = await env.pool.fetch(
        "SELECT id, state, updated_at FROM exports WHERE project_id = $1 ORDER BY id", pid
    )
    links = await env.pool.fetch(
        "SELECT id, revoked_at FROM share_links WHERE project_id = $1 ORDER BY id", pid
    )
    stored = {k: v for k, v in env.storage.objects.items()}
    uploads = {k: dict(v) for k, v in env.storage.uploads.items()}
    return (
        tuple(project) if project else None,
        [tuple(m) for m in media],
        edits,
        [tuple(e) for e in exports],
        [tuple(x) for x in links],
        stored,
        uploads,
    )
