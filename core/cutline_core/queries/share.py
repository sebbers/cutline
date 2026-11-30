"""SQL for share links. Owned by Track I (export and share).

Owner-side lookups take the owner id, so another user's link reads as missing (C8).

The public lookup (`get_public_share`) is one statement that only finds a link that is
not revoked and whose export is ready: an unknown token and a revoked one both come back
as None after the same work, so the api answers them identically. It returns only what
the public page may use (see cutline_core.models.share for the privacy rule): the
export's keys and facts, the title, and what the api needs to compute the kept words
(the edit's cuts, its pinned transcript, the source duration). None of the source
fields leave the api.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

import asyncpg
from pydantic import TypeAdapter

from cutline_core.db import Conn, Executor
from cutline_core.models.edits import Cut
from cutline_core.models.exports import ExportFormat

_CUTS = TypeAdapter(list[Cut])
_COLUMNS = "s.id, s.project_id, s.export_id, s.revision, s.token, s.created_at, s.revoked_at"
LIST_LIMIT = 200


@dataclass(frozen=True, slots=True)
class ShareLinkRow:
    id: UUID
    project_id: UUID
    export_id: UUID
    revision: int
    token: str
    created_at: datetime
    revoked_at: datetime | None


def _link(r: asyncpg.Record) -> ShareLinkRow:
    return ShareLinkRow(
        id=r["id"],
        project_id=r["project_id"],
        export_id=r["export_id"],
        revision=r["revision"],
        token=r["token"],
        created_at=r["created_at"],
        revoked_at=r["revoked_at"],
    )


async def insert_share_link(
    conn: Conn, *, project_id: UUID, export_id: UUID, revision: int, token: str
) -> ShareLinkRow:
    r = await conn.fetchrow(
        f"""INSERT INTO share_links AS s (project_id, export_id, revision, token)
            VALUES ($1, $2, $3, $4) RETURNING {_COLUMNS}""",
        project_id,
        export_id,
        revision,
        token,
    )
    assert r is not None
    return _link(r)


async def list_share_links(
    conn: Executor, project_id: UUID, *, limit: int = LIST_LIMIT
) -> list[ShareLinkRow]:
    """Newest first, revoked ones included (the owner sees them as revoked)."""
    rows = await conn.fetch(
        f"""SELECT {_COLUMNS} FROM share_links s WHERE s.project_id = $1
            ORDER BY s.created_at DESC, s.id DESC LIMIT $2""",
        project_id,
        limit,
    )
    return [_link(r) for r in rows]


async def revoke_owned(conn: Executor, *, owner_id: UUID, share_link_id: UUID) -> ShareLinkRow | None:
    """Set revoked_at (once; revoking again keeps the first time). None if not the owner's."""
    r = await conn.fetchrow(
        f"""UPDATE share_links s SET revoked_at = coalesce(s.revoked_at, now())
            FROM projects p
            WHERE s.id = $1 AND p.id = s.project_id AND p.owner_id = $2
            RETURNING {_COLUMNS}""",
        share_link_id,
        owner_id,
    )
    return _link(r) if r is not None else None


@dataclass(frozen=True, slots=True)
class PublicShareRow:
    """What the public page is built from. The source fields stay inside the api."""

    title: str
    revision: int
    format: ExportFormat
    storage_key: str
    vtt_key: str
    duration_ms: int
    width: int | None
    height: int | None
    # Used only to compute the kept words in edited time; never sent.
    cuts: list[Cut]
    transcript_id: UUID | None
    source_duration_ms: int | None
    language: str | None


async def get_public_share(conn: Executor, token: str) -> PublicShareRow | None:
    """The link's ready export, if the token exists and is not revoked."""
    r = await conn.fetchrow(
        """SELECT p.title, e.revision, e.format, e.storage_key, e.vtt_key, e.duration_ms,
                  e.width, e.height, ed.cuts::text AS cuts, ed.transcript_id,
                  m.duration_ms AS source_duration_ms, t.language
           FROM share_links s
           JOIN exports e ON e.id = s.export_id
           JOIN projects p ON p.id = s.project_id
           JOIN edits ed ON ed.project_id = e.project_id AND ed.revision = e.revision
           LEFT JOIN media m ON m.project_id = e.project_id
           LEFT JOIN transcripts t ON t.id = ed.transcript_id
           WHERE s.token = $1 AND s.revoked_at IS NULL AND e.state = 'ready'""",
        token,
    )
    if r is None:
        return None
    return PublicShareRow(
        title=r["title"],
        revision=r["revision"],
        format=r["format"],
        storage_key=r["storage_key"],
        vtt_key=r["vtt_key"],
        duration_ms=r["duration_ms"],
        width=r["width"],
        height=r["height"],
        cuts=_CUTS.validate_json(r["cuts"]),
        transcript_id=r["transcript_id"],
        source_duration_ms=r["source_duration_ms"],
        language=r["language"],
    )
