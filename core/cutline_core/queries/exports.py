"""SQL for exports, as the owner sees them. Owned by Track I (export and share).

Every lookup by export id joins the project and takes the owner id, so another user's
export reads as missing (C8). The worker's writes (rendering, ready, failed) live in
`exports_worker.py` (Track H).

Creating an export locks the edit revision row (FOR NO KEY UPDATE) after the project
(FOR KEY SHARE, see projects_q.lock_owned_project). That serializes concurrent creates
of the same revision, so the reuse check ("an identical export is already queued,
rendering or ready") can't let two duplicates through, without blocking the foreign-key
checks of other inserts (they take KEY SHARE, which NO KEY UPDATE doesn't conflict
with). Lock order is project, then edit, then the new rows: a project delete takes the
project first and waits.
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

import asyncpg

from cutline_core.db import Conn, Executor
from cutline_core.models.exports import AspectRatio, CaptionMode, Export, ExportFormat

_COLUMNS = """
    e.id, e.project_id, e.revision, e.format, e.captions, e.aspect, e.state, e.duration_ms,
    e.width, e.height, e.size_bytes, e.error, e.job_id, e.created_at, e.updated_at
"""
# States in which an identical request is answered with the existing export.
REUSABLE_STATES = ("queued", "rendering", "ready")
# The dialog shows recent exports; older ones stay in the table.
LIST_LIMIT = 100


def _export(r: asyncpg.Record) -> Export:
    return Export(
        id=r["id"],
        project_id=r["project_id"],
        revision=r["revision"],
        format=r["format"],
        captions=r["captions"],
        aspect=r["aspect"],
        state=r["state"],
        duration_ms=r["duration_ms"],
        width=r["width"],
        height=r["height"],
        size_bytes=r["size_bytes"],
        error=r["error"],
        job_id=r["job_id"],
        created_at=r["created_at"],
        updated_at=r["updated_at"],
    )


@dataclass(frozen=True, slots=True)
class ExportFiles:
    """An owned export, the project title (for download names) and its storage keys.

    The keys are internal: the api presigns them and never puts them in a response.
    """

    export: Export
    title: str
    storage_key: str | None
    captions_key: str | None
    vtt_key: str | None


async def get_owned_export(conn: Executor, *, owner_id: UUID, export_id: UUID) -> ExportFiles | None:
    r = await conn.fetchrow(
        f"""SELECT {_COLUMNS}, p.title, e.storage_key, e.captions_key, e.vtt_key
            FROM exports e JOIN projects p ON p.id = e.project_id
            WHERE e.id = $1 AND p.owner_id = $2""",
        export_id,
        owner_id,
    )
    if r is None:
        return None
    return ExportFiles(
        export=_export(r),
        title=r["title"],
        storage_key=r["storage_key"],
        captions_key=r["captions_key"],
        vtt_key=r["vtt_key"],
    )


async def get_project_export(conn: Executor, *, project_id: UUID, export_id: UUID) -> Export | None:
    """The export if it belongs to `project_id` (the caller has checked the project's owner)."""
    r = await conn.fetchrow(
        f"SELECT {_COLUMNS} FROM exports e WHERE e.id = $1 AND e.project_id = $2", export_id, project_id
    )
    return _export(r) if r is not None else None


async def list_project_exports(conn: Executor, project_id: UUID, *, limit: int = LIST_LIMIT) -> list[Export]:
    """Newest first."""
    rows = await conn.fetch(
        f"""SELECT {_COLUMNS} FROM exports e WHERE e.project_id = $1
            ORDER BY e.created_at DESC, e.id DESC LIMIT $2""",
        project_id,
        limit,
    )
    return [_export(r) for r in rows]


async def lock_edit_revision(conn: Conn, *, project_id: UUID, revision: int) -> bool:
    """Lock the saved revision for this transaction; False if it doesn't exist.

    Take the project lock first (projects_q.lock_owned_project).
    """
    found = await conn.fetchval(
        "SELECT 1 FROM edits WHERE project_id = $1 AND revision = $2 FOR NO KEY UPDATE",
        project_id,
        revision,
    )
    return found is not None


async def find_reusable(
    conn: Executor,
    *,
    project_id: UUID,
    revision: int,
    fmt: ExportFormat,
    captions: CaptionMode,
    aspect: AspectRatio,
) -> Export | None:
    """The newest identical export that is queued, rendering or ready."""
    r = await conn.fetchrow(
        f"""SELECT {_COLUMNS} FROM exports e
            WHERE e.project_id = $1 AND e.revision = $2 AND e.format = $3 AND e.captions = $4
              AND e.aspect = $5 AND e.state = ANY($6::text[])
            ORDER BY e.created_at DESC, e.id DESC LIMIT 1""",
        project_id,
        revision,
        fmt,
        captions,
        aspect,
        list(REUSABLE_STATES),
    )
    return _export(r) if r is not None else None


async def insert_queued_export(
    conn: Conn,
    *,
    export_id: UUID,
    project_id: UUID,
    revision: int,
    fmt: ExportFormat,
    captions: CaptionMode,
    aspect: AspectRatio,
    job_id: UUID,
) -> Export:
    r = await conn.fetchrow(
        f"""INSERT INTO exports AS e (id, project_id, revision, format, captions, aspect, state, job_id)
            VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7)
            RETURNING {_COLUMNS}""",
        export_id,
        project_id,
        revision,
        fmt,
        captions,
        aspect,
        job_id,
    )
    assert r is not None
    return _export(r)
