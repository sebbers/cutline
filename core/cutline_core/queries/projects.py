"""SQL for projects. Owned by Track A (API core).

Every lookup takes the owner id, so a project someone else owns is indistinguishable
from one that doesn't exist (C8).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

import asyncpg

from cutline_core.db import Conn, Executor
from cutline_core.models.projects import Project
from cutline_core.storage_keys import export_captions_key, export_media_key, export_vtt_key

_SELECT = """
    SELECT p.id, p.title, p.created_at, p.updated_at, m.id AS media_id, m.state AS media_state
    FROM projects p LEFT JOIN media m ON m.project_id = p.id
"""


def _project(row: asyncpg.Record) -> Project:
    return Project(
        id=row["id"],
        title=row["title"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        media_id=row["media_id"],
        media_state=row["media_state"],
    )


@dataclass(frozen=True, slots=True)
class PageKey:
    """Keyset position: the last (created_at, id) of the previous page."""

    created_at: datetime
    id: UUID


async def list_projects(
    conn: Executor, *, owner_id: UUID, after: PageKey | None, limit: int
) -> tuple[list[Project], PageKey | None]:
    """Newest first. Returns the page and the key of the next page, if there is one."""
    rows = await conn.fetch(
        _SELECT
        + """WHERE p.owner_id = $1
               AND ($2::timestamptz IS NULL OR (p.created_at, p.id) < ($2::timestamptz, $3::uuid))
             ORDER BY p.created_at DESC, p.id DESC
             LIMIT $4""",
        owner_id,
        after.created_at if after else None,
        after.id if after else None,
        limit + 1,
    )
    items = [_project(r) for r in rows[:limit]]
    nxt = PageKey(items[-1].created_at, items[-1].id) if len(rows) > limit else None
    return items, nxt


async def create_project(conn: Executor, *, owner_id: UUID, title: str) -> Project:
    row = await conn.fetchrow(
        """INSERT INTO projects (owner_id, title) VALUES ($1, $2)
           RETURNING id, title, created_at, updated_at, NULL::uuid AS media_id, NULL::text AS media_state""",
        owner_id,
        title,
    )
    assert row is not None
    return _project(row)


async def get_project(conn: Executor, *, owner_id: UUID, project_id: UUID) -> Project | None:
    row = await conn.fetchrow(_SELECT + "WHERE p.id = $1 AND p.owner_id = $2", project_id, owner_id)
    return _project(row) if row is not None else None


async def is_owner(conn: Executor, *, owner_id: UUID, project_id: UUID) -> bool:
    found = await conn.fetchval(
        "SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2", project_id, owner_id
    )
    return found is not None


async def lock_owned_project(conn: Conn, *, owner_id: UUID, project_id: UUID) -> bool:
    """FOR KEY SHARE on the project: it can't be deleted until this transaction ends.

    Every transaction that locks media and then inserts rows referencing the project takes
    this first, matching delete_project's order (project, then its media).
    """
    found = await conn.fetchval(
        "SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2 FOR KEY SHARE", project_id, owner_id
    )
    return found is not None


async def rename_project(conn: Conn, *, owner_id: UUID, project_id: UUID, title: str) -> Project | None:
    async with conn.transaction():
        updated = await conn.fetchval(
            "UPDATE projects SET title = $3 WHERE id = $1 AND owner_id = $2 RETURNING id",
            project_id,
            owner_id,
            title,
        )
        if updated is None:
            return None
        return await get_project(conn, owner_id=owner_id, project_id=project_id)


@dataclass(frozen=True, slots=True)
class DeletedProject:
    """Storage left behind by a deleted project, for the caller to clean up after commit."""

    object_keys: list[str]
    open_uploads: list[tuple[str, str]]  # (key, upload_id)


async def delete_project(conn: Conn, *, owner_id: UUID, project_id: UUID) -> DeletedProject | None:
    """Delete the project (rows cascade). Returns the storage to remove, or None if not found."""
    async with conn.transaction():
        found = await conn.fetchval(
            "SELECT id FROM projects WHERE id = $1 AND owner_id = $2 FOR UPDATE", project_id, owner_id
        )
        if found is None:
            return None
        media = await conn.fetch(
            "SELECT storage_key, peaks_key, upload_id, state FROM media WHERE project_id = $1", project_id
        )
        exports = await conn.fetch(
            """SELECT id, format, captions, storage_key, captions_key, vtt_key
               FROM exports WHERE project_id = $1""",
            project_id,
        )
        await conn.execute("DELETE FROM projects WHERE id = $1", project_id)
    keys: list[str] = []
    uploads: list[tuple[str, str]] = []
    for m in media:
        keys.append(m["storage_key"])
        if m["peaks_key"]:
            keys.append(m["peaks_key"])
        if m["state"] == "uploading" and m["upload_id"]:
            uploads.append((m["storage_key"], m["upload_id"]))
    for e in exports:
        keys.extend(_export_object_keys(project_id, e))
    return DeletedProject(object_keys=list(dict.fromkeys(keys)), open_uploads=uploads)


def _export_object_keys(project_id: UUID, e: asyncpg.Record) -> list[str]:
    """Every object one export may have written (all under `storage_keys.project_exports_prefix`).

    The keys in the row (set only when the export is ready), plus the deterministic keys
    for its format and captions choice: an export still rendering may already have
    uploaded some of them, and its row holds none yet. Storage has no prefix delete.
    """
    export_id: UUID = e["id"]
    keys = [k for k in (e["storage_key"], e["captions_key"], e["vtt_key"]) if k]
    keys.append(export_media_key(project_id, export_id, e["format"]))
    keys.append(export_vtt_key(project_id, export_id))
    if e["captions"] in ("vtt", "srt"):
        keys.append(export_captions_key(project_id, export_id, e["captions"]))
    return keys
