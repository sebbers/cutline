"""queries/exports_worker.py against real Postgres (Track H): transitions, C10, the backstop."""

from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass, replace

import asyncpg
import pytest

from cutline_core.models.edits import PauseCut, WordCut
from cutline_core.queries import exports_worker
from cutline_core.queries.exports_worker import ReadyFacts
from cutline_core.settings import get_settings
from cutline_core.storage_keys import export_captions_key, export_media_key, export_vtt_key

pytestmark = pytest.mark.db


@pytest.fixture
async def pool() -> AsyncIterator[asyncpg.Pool]:
    p = await asyncpg.create_pool(get_settings().database_url, min_size=1, max_size=2)
    assert p is not None
    try:
        yield p
    finally:
        await p.close()


@dataclass
class Project:
    pool: asyncpg.Pool
    user_id: uuid.UUID
    project_id: uuid.UUID
    transcript_id: uuid.UUID

    async def export(self, fmt: str = "m4a", captions: str = "none") -> uuid.UUID:
        export_id: uuid.UUID = await self.pool.fetchval(
            """INSERT INTO exports (project_id, revision, format, captions)
               VALUES ($1, 1, $2, $3) RETURNING id""",
            self.project_id,
            fmt,
            captions,
        )
        return export_id

    async def job(self, export_id: uuid.UUID, state: str = "queued") -> uuid.UUID:
        job_id: uuid.UUID = await self.pool.fetchval(
            """INSERT INTO jobs (kind, project_id, payload, state, dedupe_key, finished_at)
               VALUES ('export', $1, $2::jsonb, $3, $4, CASE WHEN $3 = 'dead' THEN now() END)
               RETURNING id""",
            self.project_id,
            json.dumps({"export_id": str(export_id)}),
            state,
            f"export:{export_id}",
        )
        return job_id

    def facts(self, export_id: uuid.UUID, fmt: str = "m4a", captions_key: str | None = None) -> ReadyFacts:
        mp4 = fmt == "mp4"
        return ReadyFacts(
            storage_key=export_media_key(self.project_id, export_id, "mp4" if mp4 else "m4a"),
            vtt_key=export_vtt_key(self.project_id, export_id),
            captions_key=captions_key,
            duration_ms=1234,
            size_bytes=5678,
            width=640 if mp4 else None,
            height=360 if mp4 else None,
        )


@pytest.fixture
async def project(pool: asyncpg.Pool) -> AsyncIterator[Project]:
    user_id = await pool.fetchval(
        "INSERT INTO users (email) VALUES ($1) RETURNING id", f"h-{uuid.uuid4().hex}@example.com"
    )
    project_id = await pool.fetchval(
        "INSERT INTO projects (owner_id, title) VALUES ($1, 'H queries') RETURNING id", user_id
    )
    media_id = await pool.fetchval(
        """INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes,
                              duration_ms, has_video)
           VALUES ($1, 'ready', $2, 'a.wav', 'audio/wav', 100, 5000, false) RETURNING id""",
        project_id,
        f"media/{uuid.uuid4()}",
    )
    transcript_id = await pool.fetchval(
        "INSERT INTO transcripts (media_id, version, model) VALUES ($1, 1, 'test') RETURNING id", media_id
    )
    await pool.executemany(
        "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms) VALUES ($1, $2, $3, $4, $5)",
        [(transcript_id, 1, "world", 600, 900), (transcript_id, 0, "hello", 100, 400)],
    )
    cuts = [
        {"kind": "words", "start_word": 1, "end_word": 2},
        {"kind": "pause", "gap": 0, "start_ms": 0, "end_ms": 50},
    ]
    await pool.execute(
        """INSERT INTO edits (project_id, revision, base_transcript_version, transcript_id, cuts)
           VALUES ($1, 1, 1, $2, $3::jsonb)""",
        project_id,
        transcript_id,
        json.dumps(cuts),
    )
    yield Project(pool, user_id, project_id, transcript_id)
    await pool.execute("DELETE FROM users WHERE id = $1", user_id)


async def test_transitions_are_conditional(project: Project) -> None:
    e = await project.export()
    async with project.pool.acquire() as conn:
        assert await exports_worker.mark_ready(conn, e, project.facts(e)) is None  # not rendering yet
        started = await exports_worker.start_rendering(conn, e)
        assert started is not None and started.state == "rendering" and started.owner_id == project.user_id
        assert await exports_worker.start_rendering(conn, e) is None  # only from queued
        ready = await exports_worker.mark_ready(conn, e, project.facts(e))
        assert ready is not None and ready.state == "ready"
        assert (ready.duration_ms, ready.size_bytes, ready.vtt_key) == (1234, 5678, project.facts(e).vtt_key)
        assert await exports_worker.mark_failed(conn, e, "x") is None  # a ready export never changes
        assert await exports_worker.mark_ready(conn, e, project.facts(e)) is None
        model = ready.to_model()
        assert model.state == "ready" and not hasattr(model, "vtt_key")


async def test_c10_check_refuses_a_ready_row_missing_a_file(project: Project) -> None:
    srt = await project.export(captions="srt")
    mp4 = await project.export(fmt="mp4")
    async with project.pool.acquire() as conn:
        for e in (srt, mp4):
            await exports_worker.start_rendering(conn, e)
        with pytest.raises(asyncpg.CheckViolationError):
            await exports_worker.mark_ready(conn, srt, project.facts(srt))  # no captions_key
        with pytest.raises(asyncpg.CheckViolationError):
            await exports_worker.mark_ready(conn, mp4, replace(project.facts(mp4, "mp4"), width=None))
        key = export_captions_key(project.project_id, srt, "srt")
        assert await exports_worker.mark_ready(conn, srt, project.facts(srt, captions_key=key)) is not None
        assert await exports_worker.mark_ready(conn, mp4, project.facts(mp4, "mp4")) is not None


async def test_failed_from_queued_or_rendering(project: Project) -> None:
    a, b = await project.export(), await project.export()
    async with project.pool.acquire() as conn:
        await exports_worker.start_rendering(conn, b)
        for e in (a, b):
            failed = await exports_worker.mark_failed(conn, e, "nope")
            assert failed is not None and (failed.state, failed.error) == ("failed", "nope")
        assert await exports_worker.mark_failed(conn, a, "again") is None
        assert await exports_worker.start_rendering(conn, a) is None


async def test_render_input_and_job_payload(project: Project) -> None:
    e = await project.export()
    job_id = await project.job(e)
    async with project.pool.acquire() as conn:
        assert await exports_worker.export_id_of_job(conn, job_id) == e
        inp = await exports_worker.render_input(conn, project.project_id, 1)
        assert await exports_worker.render_input(conn, project.project_id, 2) is None
    assert inp is not None
    assert [w.text for w in inp.words] == ["hello", "world"]  # in index order
    assert inp.cuts == [
        WordCut(kind="words", start_word=1, end_word=2),
        PauseCut(kind="pause", gap=0, start_ms=0, end_ms=50),
    ]
    assert (inp.transcript_id, inp.media_duration_ms, inp.media_state) == (
        project.transcript_id,
        5000,
        "ready",
    )


async def test_backstop_fails_exports_with_no_live_job(project: Project) -> None:
    orphan, live, dead, done = [await project.export() for _ in range(4)]
    await project.job(live, "queued")
    await project.job(dead, "dead")
    async with project.pool.acquire() as conn:
        await exports_worker.start_rendering(conn, done)
        await exports_worker.mark_ready(conn, done, project.facts(done))
        failed = await exports_worker.fail_stuck(conn, "stuck")
    ours = {f.id for f in failed if f.project_id == project.project_id}
    assert ours == {orphan, dead}
    rows = await project.pool.fetch("SELECT id, state FROM exports WHERE project_id = $1", project.project_id)
    states = {r["id"]: r["state"] for r in rows}
    assert states == {orphan: "failed", live: "queued", dead: "failed", done: "ready"}
