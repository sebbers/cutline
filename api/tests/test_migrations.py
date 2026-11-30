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
    await conn.execute("INSERT INTO exports (project_id, revision, format) VALUES ($1, 1, 'm4a')", project_id)
    await conn.execute(
        "INSERT INTO share_links (project_id, revision, token) VALUES ($1, 1, $2)", project_id, "s" * 24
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
