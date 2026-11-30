"""The initial migration against real Postgres: upgrade, constraints, downgrade, upgrade.

Runs in a throwaway database so it never touches the dev data in `cutline`.
"""

from __future__ import annotations

import subprocess
import sys
import uuid
from collections.abc import AsyncIterator
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest

from cutline_core.settings import get_settings

pytestmark = pytest.mark.db

ALEMBIC_INI = Path(__file__).resolve().parents[1] / "alembic.ini"
TABLES = {
    "users",
    "sessions",
    "magic_links",
    "projects",
    "media",
    "transcripts",
    "words",
    "edits",
    "jobs",
    "exports",
    "share_links",
}


def _with_database(url: str, name: str) -> str:
    parts = urlsplit(url)
    return urlunsplit(parts._replace(path=f"/{name}"))


def _alembic(dsn: str, *args: str) -> None:
    proc = subprocess.run(
        [sys.executable, "-m", "alembic", "-c", str(ALEMBIC_INI), "-x", f"dburl={dsn}", *args],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr


@pytest.fixture
async def scratch_dsn() -> AsyncIterator[str]:
    base = get_settings().database_url
    name = f"cutline_migtest_{uuid.uuid4().hex[:12]}"
    admin = await asyncpg.connect(_with_database(base, "postgres"))
    try:
        await admin.execute(f'CREATE DATABASE "{name}"')
        yield _with_database(base, name)
    finally:
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()


async def _tables(conn: asyncpg.Connection) -> set[str]:
    rows = await conn.fetch(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'alembic_version'"
    )
    return {r["tablename"] for r in rows}


async def test_upgrade_constraints_downgrade(scratch_dsn: str) -> None:
    _alembic(scratch_dsn, "upgrade", "head")
    conn = await asyncpg.connect(scratch_dsn)
    try:
        assert await _tables(conn) == TABLES
        await _check_constraints(conn)
    finally:
        await conn.close()

    _alembic(scratch_dsn, "downgrade", "base")
    conn = await asyncpg.connect(scratch_dsn)
    try:
        assert await _tables(conn) == set()
        assert await conn.fetchval("SELECT count(*) FROM pg_proc WHERE proname = 'set_updated_at'") == 0
    finally:
        await conn.close()

    # And it comes back up cleanly after a downgrade.
    _alembic(scratch_dsn, "upgrade", "head")


async def _check_constraints(conn: asyncpg.Connection) -> None:
    # Column types the spec pins down.
    revision_type = await conn.fetchval(
        "SELECT data_type FROM information_schema.columns"
        " WHERE table_name = 'edits' AND column_name = 'revision'"
    )
    assert revision_type == "bigint"
    for table, column in [("words", "start_ms"), ("words", "end_ms"), ("media", "duration_ms")]:
        t = await conn.fetchval(
            "SELECT data_type FROM information_schema.columns WHERE table_name = $1 AND column_name = $2",
            table,
            column,
        )
        assert t == "integer", (table, column)

    # Indexes for the job claim and for ownership lookups.
    indexes = {
        r["indexname"] for r in await conn.fetch("SELECT indexname FROM pg_indexes WHERE schemaname='public'")
    }
    assert {"jobs_claim_idx", "jobs_expired_lease_idx", "projects_owner_created_idx"} <= indexes
    claim_def = await conn.fetchval("SELECT indexdef FROM pg_indexes WHERE indexname = 'jobs_claim_idx'")
    assert "(state, run_after)" in claim_def

    user_id = await conn.fetchval("INSERT INTO users (email) VALUES ('a@example.com') RETURNING id")
    project_id = await conn.fetchval(
        "INSERT INTO projects (owner_id, title) VALUES ($1, 'P') RETURNING id", user_id
    )
    media_id = await conn.fetchval(
        """INSERT INTO media (project_id, storage_key, original_filename, mime, size_bytes)
           VALUES ($1, 'k/1', 'a.mp4', 'video/mp4', 10) RETURNING id""",
        project_id,
    )
    transcript_id = await conn.fetchval(
        "INSERT INTO transcripts (media_id, version, model) VALUES ($1, 1, 'small.en') RETURNING id", media_id
    )
    await conn.execute(
        "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms) VALUES ($1, 0, 'hi', 0, 100)",
        transcript_id,
    )

    # unique (transcript_id, idx)
    with pytest.raises(asyncpg.UniqueViolationError):
        await conn.execute(
            "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms) VALUES ($1, 0, 'x', 100, 200)",
            transcript_id,
        )
    # word times
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute(
            "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms) VALUES ($1, 1, 'x', 300, 200)",
            transcript_id,
        )
    # job states and kinds
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute("INSERT INTO jobs (kind, state) VALUES ('probe', 'bogus')")
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute("INSERT INTO jobs (kind) VALUES ('nope')")
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute("INSERT INTO jobs (kind, state) VALUES ('probe', 'running')")  # no lease
    # a big revision fits (bigint)
    await conn.execute(
        "INSERT INTO edits (project_id, revision, base_transcript_version, cuts) VALUES ($1, 1, 1, '[]')",
        project_id,
    )
    await conn.execute(
        "INSERT INTO edits (project_id, revision, base_transcript_version) VALUES ($1, 5000000000, 1)",
        project_id,
    )
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute(
            "INSERT INTO edits (project_id, revision, base_transcript_version) VALUES ($1, 0, 1)", project_id
        )
    # export states, and a ready export must have its file (C10)
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute(
            "INSERT INTO exports (project_id, revision, format, state) VALUES ($1, 1, 'mp4', 'done')",
            project_id,
        )
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute(
            "INSERT INTO exports (project_id, revision, format, state) VALUES ($1, 1, 'mp4', 'ready')",
            project_id,
        )
    # exports and share links point at a saved revision
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await conn.execute(
            "INSERT INTO exports (project_id, revision, format) VALUES ($1, 99, 'mp4')", project_id
        )
    export_id = await conn.fetchval(
        "INSERT INTO exports (project_id, revision, format) VALUES ($1, 1, 'm4a') RETURNING id", project_id
    )
    await conn.execute(
        "INSERT INTO share_links (project_id, revision, export_id, token) VALUES ($1, 1, $2, $3)",
        project_id,
        export_id,
        "s" * 24,
    )
    await conn.execute("INSERT INTO jobs (kind, project_id) VALUES ('probe', $1)", project_id)
    await conn.execute(
        "INSERT INTO sessions (user_id, token_hash, expires_at)"
        " VALUES ($1, '\\x01', now() + interval '1 day')",
        user_id,
    )

    # updated_at trigger
    before = await conn.fetchval("SELECT updated_at FROM projects WHERE id = $1", project_id)
    await conn.execute("UPDATE projects SET title = 'Q' WHERE id = $1", project_id)
    after = await conn.fetchval("SELECT updated_at FROM projects WHERE id = $1", project_id)
    assert after > before

    # Deleting the user removes everything they own.
    await conn.execute("DELETE FROM users WHERE id = $1", user_id)
    for table in sorted(TABLES):
        assert await conn.fetchval(f"SELECT count(*) FROM {table}") == 0, table


async def test_0002_migrates_claims_and_pins_edits_both_ways(scratch_dsn: str) -> None:
    _alembic(scratch_dsn, "upgrade", "0001")
    conn = await asyncpg.connect(scratch_dsn)
    try:
        user_id = await conn.fetchval("INSERT INTO users (email) VALUES ('m@example.com') RETURNING id")
        project_id = await conn.fetchval(
            "INSERT INTO projects (owner_id, title) VALUES ($1, 'P') RETURNING id", user_id
        )
        claimed = await conn.fetchval(
            """INSERT INTO media (project_id, state, storage_key, upload_id, original_filename, mime,
                                  size_bytes, error)
               VALUES ($1, 'uploading', 'k/1', 'u1', 'a.mp3', 'audio/mpeg', 10, 'completing:tok123')
               RETURNING id""",
            project_id,
        )
        tid = await conn.fetchval(
            "INSERT INTO transcripts (media_id, version, model) VALUES ($1, 1, 'm') RETURNING id", claimed
        )
        await conn.execute(
            "INSERT INTO edits (project_id, revision, base_transcript_version) VALUES ($1, 1, 1)", project_id
        )
    finally:
        await conn.close()

    _alembic(scratch_dsn, "upgrade", "head")
    conn = await asyncpg.connect(scratch_dsn)
    try:
        row = await conn.fetchrow("SELECT state, claim_token, error FROM media WHERE id = $1", claimed)
        assert row is not None and tuple(row) == ("completing", "tok123", None)
        assert await conn.fetchval("SELECT transcript_id FROM edits WHERE project_id = $1", project_id) == tid
        with pytest.raises(asyncpg.CheckViolationError):  # completing needs its token
            await conn.execute("UPDATE media SET claim_token = NULL WHERE id = $1", claimed)
        with pytest.raises(asyncpg.CheckViolationError):
            await conn.execute("INSERT INTO jobs (kind, progress) VALUES ('probe', 1.5)")
        with pytest.raises(asyncpg.ForeignKeyViolationError):  # pinned transcripts can't go alone
            await conn.execute("DELETE FROM transcripts WHERE id = $1", tid)
        # ...but deleting the owner cascades through media, transcripts and pinned edits.
        u2 = await conn.fetchval("INSERT INTO users (email) VALUES ('n@example.com') RETURNING id")
        p2 = await conn.fetchval("INSERT INTO projects (owner_id, title) VALUES ($1, 'Q') RETURNING id", u2)
        m2 = await conn.fetchval(
            """INSERT INTO media (project_id, storage_key, original_filename, mime, size_bytes)
               VALUES ($1, 'k/2', 'b.mp3', 'audio/mpeg', 10) RETURNING id""",
            p2,
        )
        t2 = await conn.fetchval(
            "INSERT INTO transcripts (media_id, version, model) VALUES ($1, 1, 'm') RETURNING id", m2
        )
        await conn.execute(
            """INSERT INTO edits (project_id, revision, base_transcript_version, transcript_id)
               VALUES ($1, 1, 1, $2)""",
            p2,
            t2,
        )
        await conn.execute("DELETE FROM users WHERE id = $1", u2)
        assert await conn.fetchval("SELECT count(*) FROM edits WHERE project_id = $1", p2) == 0
    finally:
        await conn.close()

    _alembic(scratch_dsn, "downgrade", "0001")
    conn = await asyncpg.connect(scratch_dsn)
    try:
        row = await conn.fetchrow("SELECT state, error FROM media WHERE id = $1", claimed)
        assert row is not None and tuple(row) == ("uploading", "completing:tok123")
        # Deleting the project still cascades through everything.
        await conn.execute("DELETE FROM users WHERE id = $1", user_id)
    finally:
        await conn.close()
    _alembic(scratch_dsn, "upgrade", "head")


async def test_0003_export_files_and_share_links_point_at_an_export(scratch_dsn: str) -> None:
    _alembic(scratch_dsn, "upgrade", "0002")
    conn = await asyncpg.connect(scratch_dsn)
    try:
        user_id = await conn.fetchval("INSERT INTO users (email) VALUES ('s@example.com') RETURNING id")
        project_id = await conn.fetchval(
            "INSERT INTO projects (owner_id, title) VALUES ($1, 'P') RETURNING id", user_id
        )
        for rev in (1, 2):
            await conn.execute(
                "INSERT INTO edits (project_id, revision, base_transcript_version) VALUES ($1, $2, 1)",
                project_id,
                rev,
            )
        # A pre-0003 "ready" export (has no edit.vtt), and links on revisions 1 and 2.
        old_ready = await conn.fetchval(
            """INSERT INTO exports (project_id, revision, format, state, storage_key, duration_ms)
               VALUES ($1, 1, 'm4a', 'ready', 'k/old', 100) RETURNING id""",
            project_id,
        )
        for rev, token in ((1, "a" * 20), (2, "b" * 20)):
            await conn.execute(
                "INSERT INTO share_links (project_id, revision, token) VALUES ($1, $2, $3)",
                project_id,
                rev,
                token,
            )
    finally:
        await conn.close()

    _alembic(scratch_dsn, "upgrade", "head")
    conn = await asyncpg.connect(scratch_dsn)
    try:
        # The old ready export can't meet the new C10 check, so it is failed, and no link
        # had a ready export to point at, so none survive.
        row = await conn.fetchrow("SELECT state, error FROM exports WHERE id = $1", old_ready)
        assert row is not None and row["state"] == "failed" and row["error"]
        assert await conn.fetchval("SELECT count(*) FROM share_links") == 0
        nullable = await conn.fetchval(
            "SELECT is_nullable FROM information_schema.columns"
            " WHERE table_name = 'share_links' AND column_name = 'export_id'"
        )
        assert nullable == "NO"

        # C10: a ready export has every file it promises.
        async def ready(**cols: object) -> None:
            base: dict[str, object] = {
                "project_id": project_id,
                "revision": 1,
                "format": "mp4",
                "captions": "vtt",
                "state": "ready",
                "storage_key": f"m/{uuid.uuid4()}",
                "captions_key": f"c/{uuid.uuid4()}",
                "vtt_key": f"v/{uuid.uuid4()}",
                "duration_ms": 1000,
                "size_bytes": 10,
                "width": 1280,
                "height": 720,
            }
            base.update(cols)
            names = ", ".join(base)
            params = ", ".join(f"${i}" for i in range(1, len(base) + 1))
            await conn.execute(f"INSERT INTO exports ({names}) VALUES ({params})", *base.values())

        await ready()
        await ready(format="m4a", captions="none", captions_key=None, width=None, height=None)
        await ready(captions="burn_in", captions_key=None)
        for bad in (
            {"vtt_key": None},
            {"size_bytes": None},
            {"storage_key": None},
            {"duration_ms": None},
            {"captions_key": None},  # asked for a vtt sidecar
            {"captions": "none"},  # a sidecar nobody asked for
            {"width": None},  # an mp4 has a picture
        ):
            with pytest.raises(asyncpg.CheckViolationError):
                await ready(**bad)
        with pytest.raises(asyncpg.CheckViolationError):
            await ready(size_bytes=0)

        # share_links.export_id: required, same project and revision, cascades.
        export_id = await conn.fetchval(
            "SELECT id FROM exports WHERE state = 'ready' AND format = 'mp4' AND captions = 'vtt'"
        )
        with pytest.raises(asyncpg.NotNullViolationError):
            await conn.execute(
                "INSERT INTO share_links (project_id, revision, token) VALUES ($1, 1, $2)",
                project_id,
                "c" * 20,
            )
        with pytest.raises(asyncpg.ForeignKeyViolationError):  # the export is revision 1
            await conn.execute(
                "INSERT INTO share_links (project_id, revision, export_id, token) VALUES ($1, 2, $2, $3)",
                project_id,
                export_id,
                "d" * 20,
            )
        other = await conn.fetchval(
            "INSERT INTO projects (owner_id, title) VALUES ($1, 'Q') RETURNING id", user_id
        )
        await conn.execute(
            "INSERT INTO edits (project_id, revision, base_transcript_version) VALUES ($1, 1, 1)", other
        )
        with pytest.raises(asyncpg.ForeignKeyViolationError):  # the export is another project's
            await conn.execute(
                "INSERT INTO share_links (project_id, revision, export_id, token) VALUES ($1, 1, $2, $3)",
                other,
                export_id,
                "e" * 20,
            )
        await conn.execute(
            """INSERT INTO share_links (project_id, revision, export_id, token, revoked_at)
               VALUES ($1, 1, $2, $3, now())""",
            project_id,
            export_id,
            "f" * 20,
        )
        await conn.execute("DELETE FROM exports WHERE id = $1", export_id)
        assert await conn.fetchval("SELECT count(*) FROM share_links") == 0
    finally:
        await conn.close()

    _alembic(scratch_dsn, "downgrade", "0002")
    conn = await asyncpg.connect(scratch_dsn)
    try:
        cols = {
            r["column_name"]
            for r in await conn.fetch(
                "SELECT column_name FROM information_schema.columns"
                " WHERE table_name IN ('exports', 'share_links')"
            )
        }
        assert not cols & {"export_id", "vtt_key", "width", "height", "size_bytes"}
        await conn.execute("DELETE FROM users WHERE id = $1", user_id)
    finally:
        await conn.close()
    _alembic(scratch_dsn, "upgrade", "head")
