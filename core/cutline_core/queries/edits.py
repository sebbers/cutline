"""SQL for edits. Owned by Track A (API core).

Append-only: each save inserts the next revision; rows are never updated. The primary
key (project_id, revision) is what makes concurrent saves of the same revision safe:
both try to insert revision N+1 and exactly one row can exist (C6).
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from uuid import UUID

import asyncpg
from pydantic import TypeAdapter

from cutline_core.db import Conn, Executor
from cutline_core.models.edits import Cut, Edit

_CUTS = TypeAdapter(list[Cut])


def _edit(r: asyncpg.Record) -> Edit:
    return Edit(
        project_id=r["project_id"],
        revision=r["revision"],
        base_transcript_version=r["base_transcript_version"],
        transcript_id=r["transcript_id"],
        cuts=_CUTS.validate_json(r["cuts"]),
        created_at=r["created_at"],
    )


def empty_edit(project_id: UUID) -> Edit:
    """What a project with no saved edit reports: revision 0, no cuts."""
    return Edit(
        project_id=project_id,
        revision=0,
        base_transcript_version=None,
        transcript_id=None,
        cuts=[],
        created_at=None,
    )


async def current_edit(conn: Executor, project_id: UUID) -> Edit:
    r = await conn.fetchrow(
        """SELECT project_id, revision, base_transcript_version, transcript_id, cuts::text AS cuts,
                  created_at
           FROM edits WHERE project_id = $1 ORDER BY revision DESC LIMIT 1""",
        project_id,
    )
    return _edit(r) if r is not None else empty_edit(project_id)


async def has_revisions(conn: Executor, project_id: UUID) -> bool:
    found = await conn.fetchval("SELECT 1 FROM edits WHERE project_id = $1 LIMIT 1", project_id)
    return found is not None


async def insert_revision(
    conn: Conn,
    *,
    project_id: UUID,
    revision: int,
    base_transcript_version: int,
    transcript_id: UUID,
    cuts: Sequence[Cut],
) -> Edit | None:
    """Insert `revision`, pinned to `transcript_id`. None if that revision already exists."""
    r = await conn.fetchrow(
        """INSERT INTO edits (project_id, revision, base_transcript_version, transcript_id, cuts)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (project_id, revision) DO NOTHING
           RETURNING project_id, revision, base_transcript_version, transcript_id, cuts::text AS cuts,
                     created_at""",
        project_id,
        revision,
        base_transcript_version,
        transcript_id,
        json.dumps([c.model_dump(mode="json") for c in cuts]),
    )
    return _edit(r) if r is not None else None
