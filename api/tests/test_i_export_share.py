"""Track I: exports and share links against real Postgres.

The queue is the real one (Track B); `queue.publish_event` is wrapped to record what is
published and, for the atomicity test, to fail. Storage is InMemoryStorage with its
presign calls recorded. Ownership of every route (C8) is audited in test_a_api.py; the
cases here are the ones specific to exports and sharing.
"""

from __future__ import annotations

import asyncio
import itertools
import json
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import asyncpg
import httpx
import pytest
from fastapi import FastAPI

from cutline_api.app import create_app
from cutline_api.deps import get_app_settings
from cutline_api.routes import share as share_routes
from cutline_core import queue
from cutline_core.email import RecordingEmailSender
from cutline_core.models import ServerEvent
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage
from cutline_core.storage_keys import (
    export_captions_key,
    export_media_key,
    export_vtt_key,
    project_exports_prefix,
)

pytestmark = pytest.mark.db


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
class RecordingStorage(InMemoryStorage):
    """InMemoryStorage that remembers every presign (key, download filename)."""

    presigned: list[tuple[str, str | None]] = field(default_factory=list)

    async def presign_get(
        self, key: str, *, expires_s: int = 3600, download_filename: str | None = None
    ) -> str:
        self.presigned.append((key, download_filename))
        return await super().presign_get(key, expires_s=expires_s, download_filename=download_filename)


@dataclass
class Published:
    events: list[tuple[UUID, ServerEvent, bool]] = field(default_factory=list)
    fail_on_export: bool = False


@dataclass
class Env:
    app: FastAPI
    pool: asyncpg.Pool
    storage: RecordingStorage
    email: RecordingEmailSender
    published: Published
    stack: AsyncExitStack

    async def client(self) -> httpx.AsyncClient:
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="https://testserver")
        return await self.stack.enter_async_context(c)

    async def sign_in(self) -> httpx.AsyncClient:
        email = f"user-{uuid4().hex[:12]}@example.com"
        c = await self.client()
        r = await c.post("/v1/auth/magic-link", json={"email": email})
        assert r.status_code == 202, r.text
        token = parse_qs(urlsplit(self.email.last_link_to(email)).query)["token"][0]
        r = await c.post("/v1/auth/verify", json={"token": token})
        assert r.status_code == 200, r.text
        return c

    def export_events(self) -> list[tuple[UUID, ServerEvent, bool]]:
        return [e for e in self.published.events if e[1].root.type == "export"]


@pytest.fixture
async def env(pool: asyncpg.Pool, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[Env]:
    app = create_app()
    storage, sender, published = RecordingStorage(), RecordingEmailSender(), Published()
    app.state.pool, app.state.storage, app.state.email_sender = pool, storage, sender
    real_publish = queue.publish_event

    async def publish(conn: asyncpg.Connection, user_id: UUID, event: ServerEvent) -> None:
        published.events.append((user_id, event, conn.is_in_transaction()))
        if published.fail_on_export and event.root.type == "export":
            raise RuntimeError("publish failed")
        await real_publish(conn, user_id, event)

    monkeypatch.setattr(queue, "publish_event", publish)
    settings = Settings(magic_link_global_rate_limit=10**9, public_base_url="https://cutline.test")
    app.dependency_overrides[get_app_settings] = lambda: settings
    async with AsyncExitStack() as stack:
        yield Env(app, pool, storage, sender, published, stack)


# --- seeding --------------------------------------------------------------------------

Words = list[tuple[str, int, int]]
WORDS: Words = [("hello", 0, 400), ("um", 600, 800), ("world", 1000, 1500)]


@dataclass(frozen=True)
class Seeded:
    project_id: str
    media_key: str


async def new_project(c: httpx.AsyncClient, title: str = "Episode 1") -> str:
    r = await c.post("/v1/projects", json={"title": title})
    assert r.status_code == 201, r.text
    project_id: str = r.json()["id"]
    return project_id


async def seed(
    env: Env,
    c: httpx.AsyncClient,
    *,
    title: str = "Episode 1",
    has_video: bool = True,
    state: str = "ready",
    words: Words = WORDS,
    duration_ms: int = 2000,
    revisions: list[list[dict[str, Any]]] | None = None,
    language: str | None = None,
) -> Seeded:
    """A project with media, transcript version 1 and saved revisions (default: one, uncut)."""
    pid = await new_project(c, title)
    key = f"media/{pid}/{uuid4()}"
    async with env.pool.acquire() as conn, conn.transaction():
        media_id = await conn.fetchval(
            """INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes,
                                  duration_ms, has_video, peaks_key)
               VALUES ($1, $2, $3, 'a.mp4', 'video/mp4', 10, $4, $5, $6) RETURNING id""",
            UUID(pid),
            state,
            key,
            duration_ms,
            has_video,
            f"peaks/{pid}/source-peaks",
        )
        tid = await conn.fetchval(
            """INSERT INTO transcripts (media_id, version, model, language)
               VALUES ($1, 1, 'small.en', $2) RETURNING id""",
            media_id,
            language,
        )
        await conn.executemany(
            "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms) VALUES ($1, $2, $3, $4, $5)",
            [(tid, i, t, s, e) for i, (t, s, e) in enumerate(words)],
        )
        for n, cuts in enumerate(revisions if revisions is not None else [[]], start=1):
            await conn.execute(
                """INSERT INTO edits (project_id, revision, base_transcript_version, transcript_id, cuts)
                   VALUES ($1, $2, 1, $3, $4::jsonb)""",
                UUID(pid),
                n,
                tid,
                json.dumps(cuts),
            )
    return Seeded(pid, key)


async def mark_ready(env: Env, export: dict[str, Any], *, duration_ms: int = 1500) -> None:
    """What Track H's worker does when the render is uploaded: keys and facts, then ready."""
    pid, eid = UUID(export["project_id"]), UUID(export["id"])
    captions_key = (
        export_captions_key(pid, eid, export["captions"]) if export["captions"] in ("vtt", "srt") else None
    )
    mp4 = export["format"] == "mp4"
    await env.pool.execute(
        """UPDATE exports SET state = 'ready', storage_key = $2, vtt_key = $3, captions_key = $4,
                  duration_ms = $5, size_bytes = 1234, width = $6, height = $7
           WHERE id = $1""",
        eid,
        export_media_key(pid, eid, export["format"]),
        export_vtt_key(pid, eid),
        captions_key,
        duration_ms,
        1920 if mp4 else None,
        1080 if mp4 else None,
    )


async def create_export(c: httpx.AsyncClient, pid: str, **body: Any) -> httpx.Response:
    return await c.post(f"/v1/projects/{pid}/exports", json={"revision": 1, "format": "mp4", **body})


async def ready_export(env: Env, c: httpx.AsyncClient, pid: str, **body: Any) -> dict[str, Any]:
    r = await create_export(c, pid, **body)
    assert r.status_code == 201, r.text
    export: dict[str, Any] = r.json()
    await mark_ready(env, export)
    return export


async def share(c: httpx.AsyncClient, pid: str, export_id: str) -> httpx.Response:
    return await c.post(f"/v1/projects/{pid}/share-links", json={"export_id": export_id})


# --- create, reuse, status ------------------------------------------------------------


async def test_create_export_enqueues_one_job_in_the_same_transaction(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    r = await create_export(c, s.project_id, captions="vtt", aspect="9:16")
    assert r.status_code == 201, r.text
    export = r.json()
    assert export["state"] == "queued" and export["revision"] == 1
    assert (export["format"], export["captions"], export["aspect"]) == ("mp4", "vtt", "9:16")

    job = await env.pool.fetchrow(
        "SELECT kind, payload::text, dedupe_key, project_id FROM jobs WHERE id = $1", UUID(export["job_id"])
    )
    assert job is not None
    assert job["kind"] == "export"
    assert json.loads(job["payload"]) == {"export_id": export["id"]}
    assert job["dedupe_key"] == f"export:{export['id']}"
    assert job["project_id"] == UUID(s.project_id)

    [(_, event, in_tx)] = env.export_events()
    assert in_tx and event.root.type == "export"
    assert str(event.root.export.id) == export["id"] and event.root.export.state == "queued"

    r = await c.get(f"/v1/exports/{export['id']}")
    assert r.status_code == 200 and r.json() == export


async def test_a_failing_publish_rolls_back_the_export_and_its_job(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    env.published.fail_on_export = True
    with pytest.raises(RuntimeError, match="publish failed"):
        await create_export(c, s.project_id)
    pid = UUID(s.project_id)
    assert await env.pool.fetchval("SELECT count(*) FROM exports WHERE project_id = $1", pid) == 0
    assert await env.pool.fetchval("SELECT count(*) FROM jobs WHERE project_id = $1", pid) == 0


async def test_identical_export_is_reused_while_queued_rendering_or_ready(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c, revisions=[[], [{"kind": "words", "start_word": 1, "end_word": 2}]])
    first = (await create_export(c, s.project_id, captions="srt")).json()
    again = await create_export(c, s.project_id, captions="srt")
    assert again.status_code == 201 and again.json()["id"] == first["id"]

    await env.pool.execute("UPDATE exports SET state = 'rendering' WHERE id = $1", UUID(first["id"]))
    assert (await create_export(c, s.project_id, captions="srt")).json()["id"] == first["id"]
    await mark_ready(env, first)
    assert (await create_export(c, s.project_id, captions="srt")).json()["id"] == first["id"]

    # Any difference makes a new export: captions, aspect, format, revision.
    others = [
        await create_export(c, s.project_id, captions="vtt"),
        await create_export(c, s.project_id, captions="srt", aspect="16:9"),
        await create_export(c, s.project_id, format="m4a", captions="srt"),
        await create_export(c, s.project_id, revision=2, captions="srt"),
    ]
    ids = {r.json()["id"] for r in others}
    assert len(ids) == 4 and first["id"] not in ids

    jobs = await env.pool.fetchval("SELECT count(*) FROM jobs WHERE project_id = $1", UUID(s.project_id))
    assert jobs == 5
    assert len(env.export_events()) == 5  # reuse publishes nothing


async def test_a_failed_export_is_not_reused(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    first = (await create_export(c, s.project_id)).json()
    await env.pool.execute(
        "UPDATE exports SET state = 'failed', error = 'boom' WHERE id = $1", UUID(first["id"])
    )
    r = await create_export(c, s.project_id)
    assert r.status_code == 201 and r.json()["id"] != first["id"]


async def test_concurrent_identical_creates_make_one_export(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    results = await asyncio.gather(*(create_export(c, s.project_id) for _ in range(6)))
    assert all(r.status_code == 201 for r in results), [r.text for r in results]
    assert len({r.json()["id"] for r in results}) == 1
    count = await env.pool.fetchval("SELECT count(*) FROM exports WHERE project_id = $1", UUID(s.project_id))
    assert count == 1


@pytest.mark.parametrize(
    ("setup", "body", "code"),
    [
        ({}, {"revision": 2}, "no_such_revision"),
        ({"state": "transcribing"}, {}, "media_not_ready"),
        ({"state": "failed"}, {}, "media_not_ready"),
        ({"has_video": False}, {"format": "mp4"}, "no_video"),
    ],
)
async def test_create_export_conflicts(
    env: Env, setup: dict[str, Any], body: dict[str, Any], code: str
) -> None:
    c = await env.sign_in()
    s = await seed(env, c, **setup)
    r = await create_export(c, s.project_id, **body)
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == code
    assert (
        await env.pool.fetchval("SELECT count(*) FROM exports WHERE project_id = $1", UUID(s.project_id)) == 0
    )
    assert await env.pool.fetchval("SELECT count(*) FROM jobs WHERE project_id = $1", UUID(s.project_id)) == 0


async def test_audio_only_media_exports_m4a(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c, has_video=False)
    r = await create_export(c, s.project_id, format="m4a")
    assert r.status_code == 201, r.text


async def test_project_without_media_cannot_export(env: Env) -> None:
    c = await env.sign_in()
    pid = await new_project(c)
    r = await create_export(c, pid)
    assert r.status_code == 409  # no saved revision either: nothing to render


@pytest.mark.parametrize("body", [{"captions": "burn_in"}, {"aspect": "9:16"}])
async def test_m4a_with_picture_options_is_422(env: Env, body: dict[str, Any]) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    r = await create_export(c, s.project_id, format="m4a", **body)
    assert r.status_code == 422


async def test_export_list_is_newest_first_and_only_this_project(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    other = await seed(env, c)
    a = (await create_export(c, s.project_id)).json()
    b = (await create_export(c, s.project_id, captions="vtt")).json()
    await create_export(c, other.project_id)
    r = await c.get(f"/v1/projects/{s.project_id}/exports")
    assert r.status_code == 200
    assert [e["id"] for e in r.json()["items"]] == [b["id"], a["id"]]


# --- download --------------------------------------------------------------------------


async def test_download_is_409_until_ready(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    export = (await create_export(c, s.project_id)).json()
    r = await c.get(f"/v1/exports/{export['id']}/download")
    assert r.status_code == 409 and r.json()["error"]["code"] == "export_not_ready"


async def test_download_presigns_the_file_and_sidecar_with_friendly_names(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c, title="My talk")
    export = await ready_export(env, c, s.project_id, captions="srt")
    r = await c.get(f"/v1/exports/{export['id']}/download")
    assert r.status_code == 200, r.text
    body = r.json()
    pid, eid = UUID(s.project_id), UUID(export["id"])
    assert body["media_url"] == f"memory://{export_media_key(pid, eid, 'mp4')}"
    assert body["captions_url"] == f"memory://{export_captions_key(pid, eid, 'srt')}"
    assert body["expires_at"]
    assert (export_media_key(pid, eid, "mp4"), "My talk (edit).mp4") in env.storage.presigned
    assert (export_captions_key(pid, eid, "srt"), "My talk (edit).srt") in env.storage.presigned


async def test_download_without_sidecar(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    export = await ready_export(env, c, s.project_id, captions="burn_in")
    body = (await c.get(f"/v1/exports/{export['id']}/download")).json()
    assert body["captions_url"] is None


# --- share links ------------------------------------------------------------------------


async def test_share_link_needs_a_ready_export_of_this_project(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    other = await seed(env, c)
    queued = (await create_export(c, s.project_id)).json()
    r = await share(c, s.project_id, queued["id"])
    assert r.status_code == 409 and r.json()["error"]["code"] == "export_not_ready"

    elsewhere = await ready_export(env, c, other.project_id)
    r = await share(c, s.project_id, elsewhere["id"])
    assert r.status_code == 409 and r.json()["error"]["code"] == "export_not_in_project"

    r = await share(c, s.project_id, str(uuid4()))
    assert r.status_code == 409


async def test_another_users_export_cannot_be_shared_from_my_project(env: Env) -> None:
    a = await env.sign_in()
    b = await env.sign_in()
    sa = await seed(env, a)
    sb = await seed(env, b)
    export = await ready_export(env, a, sa.project_id)
    r = await share(b, sb.project_id, export["id"])
    assert r.status_code == 409
    assert (
        await env.pool.fetchval("SELECT count(*) FROM share_links WHERE export_id = $1", UUID(export["id"]))
        == 0
    )


async def test_create_list_and_revoke_share_links(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    export = await ready_export(env, c, s.project_id)
    r = await share(c, s.project_id, export["id"])
    assert r.status_code == 201, r.text
    link = r.json()
    assert link["export_id"] == export["id"] and link["revision"] == 1 and link["revoked_at"] is None
    assert len(link["token"]) >= 32
    assert link["url"] == f"https://cutline.test/s/{link['token']}"
    second = (await share(c, s.project_id, export["id"])).json()
    assert second["token"] != link["token"]

    listed = (await c.get(f"/v1/projects/{s.project_id}/share-links")).json()["items"]
    assert [x["id"] for x in listed] == [second["id"], link["id"]]

    public = await env.client()
    assert (await public.get(f"/v1/public/share/{link['token']}")).status_code == 200
    r = await c.post(f"/v1/share-links/{link['id']}/revoke")
    assert r.status_code == 200 and r.json()["revoked_at"] is not None
    again = await c.post(f"/v1/share-links/{link['id']}/revoke")
    assert again.json()["revoked_at"] == r.json()["revoked_at"]  # idempotent
    assert (await public.get(f"/v1/public/share/{link['token']}")).status_code == 404
    assert (await public.get(f"/v1/public/share/{second['token']}")).status_code == 200


async def test_revoked_and_unknown_tokens_answer_the_same_404(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    export = await ready_export(env, c, s.project_id)
    link = (await share(c, s.project_id, export["id"])).json()
    await c.post(f"/v1/share-links/{link['id']}/revoke")
    public = await env.client()
    revoked = await public.get(f"/v1/public/share/{link['token']}")
    unknown = await public.get(f"/v1/public/share/{'x' * len(link['token'])}")
    assert revoked.status_code == unknown.status_code == 404
    assert revoked.content == unknown.content
    assert dict(revoked.headers) == dict(unknown.headers)
    assert revoked.headers["cache-control"] == "no-store"
    assert revoked.headers["referrer-policy"] == "no-referrer"


async def test_public_share_is_rate_limited_per_ip(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(share_routes, "PUBLIC_SHARE_RATE_LIMIT", 3)
    public = await env.client()
    answers = [await public.get(f"/v1/public/share/{'y' * 32}") for _ in range(4)]
    assert [r.status_code for r in answers] == [404, 404, 404, 429]
    assert answers[3].json()["error"]["code"] == "rate_limited"
    assert answers[3].headers["cache-control"] == "no-store"


# --- the public view and the privacy rule -------------------------------------------------

SECRET_WORDS: Words = [
    ("Welcome", 0, 400),
    ("PRIVATEALPHA", 500, 900),
    ("PRIVATEZERO", 950, 950),  # zero-length: cutting it removes no audio
    ("everyone", 1000, 1400),
    ("PRIVATEBETA", 1600, 2000),
    ("goodbye", 2200, 2600),
]
SECRET_CUTS = [
    {"kind": "words", "start_word": 1, "end_word": 3},
    {"kind": "words", "start_word": 4, "end_word": 5},
]


async def test_public_share_shows_only_the_export_and_kept_words(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(
        env, c, title="Launch", words=SECRET_WORDS, duration_ms=3000, revisions=[SECRET_CUTS], language="en"
    )
    export = await ready_export(env, c, s.project_id, captions="srt")
    link = (await share(c, s.project_id, export["id"])).json()

    public = await env.client()  # no session
    r = await public.get(f"/v1/public/share/{link['token']}")
    assert r.status_code == 200, r.text
    assert r.headers["cache-control"] == "no-store"
    body = r.json()
    pid, eid = UUID(s.project_id), UUID(export["id"])
    assert body["title"] == "Launch" and body["revision"] == 1 and body["language"] == "en"
    assert body["media"] == {
        "playback_url": f"memory://{export_media_key(pid, eid, 'mp4')}",
        "mime": "video/mp4",
        "duration_ms": 1500,
        "has_video": True,
        "width": 1920,
        "height": 1080,
    }
    # The share page plays edit.vtt, not the user's sidecar choice.
    assert body["captions_url"] == f"memory://{export_vtt_key(pid, eid)}"
    words = body["words"]
    assert [w["text"] for w in words] == ["Welcome", "everyone", "goodbye"]
    assert all(set(w) == {"text", "start_ms", "end_ms"} for w in words)
    assert words[0] == {"text": "Welcome", "start_ms": 0, "end_ms": 400}
    # Edited time: each kept word starts no later than in the source, in order, no overlap.
    assert words[1]["start_ms"] < 1000 and words[2]["start_ms"] < 2200
    assert all(a["end_ms"] <= b["start_ms"] for a, b in itertools.pairwise(words))


async def test_privacy_no_cut_text_and_no_source_in_the_public_view(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c, words=SECRET_WORDS, duration_ms=3000, revisions=[SECRET_CUTS])
    export = await ready_export(env, c, s.project_id)
    link = (await share(c, s.project_id, export["id"])).json()
    r = await (await env.client()).get(f"/v1/public/share/{link['token']}")
    # The headers are part of what a viewer receives too.
    text = r.text + "\n" + "\n".join(f"{k}: {v}" for k, v in r.headers.items())
    assert r.headers["cache-control"] == "no-store" and r.headers["referrer-policy"] == "no-referrer"

    for secret in ("PRIVATEALPHA", "PRIVATEZERO", "PRIVATEBETA", "PRIVATE"):
        assert secret not in text
    assert s.media_key not in text and f"media/{s.project_id}" not in text  # no source key or URL
    assert "peaks" not in text
    for field_name in ('"index"', '"cuts"', '"kept"', '"source', '"start_word"', '"gap"'):
        assert field_name not in text
    # Nothing in storage outside the export's own prefix was presigned.
    assert all(key.startswith(f"exports/{s.project_id}/{export['id']}/") for key, _ in env.storage.presigned)


async def test_public_share_uses_the_exports_revision_not_the_newest_edit(env: Env) -> None:
    c = await env.sign_in()
    # Revision 1 cuts the PRIVATE words; revision 2, saved after the export, restores them
    # all and cuts "everyone" instead.
    newer = [{"kind": "words", "start_word": 3, "end_word": 4}]
    s = await seed(env, c, words=SECRET_WORDS, duration_ms=3000, revisions=[SECRET_CUTS, newer])
    export = await ready_export(env, c, s.project_id)  # revision 1
    link = (await share(c, s.project_id, export["id"])).json()
    assert link["revision"] == 1
    r = await (await env.client()).get(f"/v1/public/share/{link['token']}")
    body = r.json()
    assert body["revision"] == 1
    assert [w["text"] for w in body["words"]] == ["Welcome", "everyone", "goodbye"]
    assert "PRIVATE" not in r.text


async def test_public_share_of_an_edit_with_no_kept_words(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c, revisions=[[{"kind": "words", "start_word": 0, "end_word": 3}]])
    export = await ready_export(env, c, s.project_id)
    link = (await share(c, s.project_id, export["id"])).json()
    body = (await (await env.client()).get(f"/v1/public/share/{link['token']}")).json()
    assert body["words"] == [] and body["captions_url"] is None
    assert "hello" not in json.dumps(body)


async def test_share_links_go_with_the_project(env: Env) -> None:
    c = await env.sign_in()
    s = await seed(env, c)
    export = await ready_export(env, c, s.project_id)
    link = (await share(c, s.project_id, export["id"])).json()
    assert (await c.delete(f"/v1/projects/{s.project_id}")).status_code == 204
    assert (await (await env.client()).get(f"/v1/public/share/{link['token']}")).status_code == 404


async def test_deleting_a_project_removes_every_export_object(env: Env) -> None:
    """Every key under the project's exports prefix goes: a ready export's file, sidecar and
    edit.vtt, and what an export still rendering has already uploaded (its row has no keys
    yet). Another project's export objects stay."""
    c = await env.sign_in()
    s = await seed(env, c)
    other = await seed(env, c, title="Other")
    ready = await ready_export(env, c, s.project_id, captions="srt")
    rendering = (await create_export(c, s.project_id, captions="vtt", aspect="9:16")).json()
    kept = await ready_export(env, c, other.project_id, captions="vtt")
    pid, oid = UUID(s.project_id), UUID(other.project_id)
    rid, gid, kid = UUID(ready["id"]), UUID(rendering["id"]), UUID(kept["id"])
    await env.pool.execute("UPDATE exports SET state = 'rendering' WHERE id = $1", gid)
    written = [
        export_media_key(pid, rid, "mp4"),
        export_captions_key(pid, rid, "srt"),
        export_vtt_key(pid, rid),
        export_media_key(pid, gid, "mp4"),
        export_captions_key(pid, gid, "vtt"),
        export_vtt_key(pid, gid),
    ]
    others = [
        export_media_key(oid, kid, "mp4"),
        export_captions_key(oid, kid, "vtt"),
        export_vtt_key(oid, kid),
    ]
    for key in written + others:
        await env.storage.put_bytes(key, b"x", content_type="application/octet-stream")

    assert (await c.delete(f"/v1/projects/{s.project_id}")).status_code == 204
    prefix = project_exports_prefix(pid)
    assert [k for k in env.storage.objects if k.startswith(prefix)] == []
    assert all(k in env.storage.objects for k in others)
