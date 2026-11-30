"""SQL the export worker runs on `exports` rows. Owned by Track H (export worker).

Track I owns `queries/exports.py` (the api side). Like `media_worker.py`, every state
change here is conditional on the state it moves from, so a job that runs twice can't
move a row backwards, out of "failed", or out of "ready" (a ready export never changes
again). The database's `exports_ready_has_file` check refuses a ready row that lacks
any of its files (C10).

State machine of one export (docs/export-and-share.md):

    queued --worker starts--> rendering --verified and uploaded--> ready
       \\                         \\--permanent error / dead job--> failed
        \\--dead job--> failed
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

import asyncpg
from pydantic import TypeAdapter

from cutline_core.db import Conn
from cutline_core.models.edits import Cut
from cutline_core.models.exports import AspectRatio, CaptionMode, Export, ExportFormat, ExportState
from cutline_core.timeline import Word

_CUTS = TypeAdapter(list[Cut])

_COLUMNS = """
    e.id, e.project_id, p.owner_id, e.revision, e.format, e.captions, e.aspect, e.state,
    e.storage_key, e.captions_key, e.vtt_key, e.duration_ms, e.width, e.height, e.size_bytes,
    e.error, e.created_at, e.updated_at
"""


@dataclass(frozen=True, slots=True)
class ExportRow:
    id: UUID
    project_id: UUID
    owner_id: UUID
    revision: int
    format: ExportFormat
    captions: CaptionMode
    aspect: AspectRatio
    state: ExportState
    storage_key: str | None
    captions_key: str | None
    vtt_key: str | None
    duration_ms: int | None
    width: int | None
    height: int | None
    size_bytes: int | None
    error: str | None
    created_at: datetime
    updated_at: datetime

    def to_model(self) -> Export:
        """The owner's view (no keys)."""
        return Export(
            id=self.id,
            project_id=self.project_id,
            revision=self.revision,
            format=self.format,
            captions=self.captions,
            aspect=self.aspect,
            state=self.state,
            duration_ms=self.duration_ms,
            width=self.width,
            height=self.height,
            size_bytes=self.size_bytes,
            error=self.error,
            created_at=self.created_at,
            updated_at=self.updated_at,
        )


def _row(record: asyncpg.Record | None) -> ExportRow | None:
    return None if record is None else ExportRow(**dict(record))


async def get_export(conn: Conn, export_id: UUID, *, for_update: bool = False) -> ExportRow | None:
    """The export with its project's owner. `for_update` locks the export row only."""
    lock = "FOR UPDATE OF e" if for_update else ""
    record = await conn.fetchrow(
        f"SELECT {_COLUMNS} FROM exports e JOIN projects p ON p.id = e.project_id WHERE e.id = $1 {lock}",
        export_id,
    )
    return _row(record)


async def _update(conn: Conn, sql_set: str, where: str, *args: object) -> ExportRow | None:
    record = await conn.fetchrow(
        f"""
        WITH e AS (
            UPDATE exports SET {sql_set} WHERE {where} RETURNING *
        )
        SELECT {_COLUMNS} FROM e JOIN projects p ON p.id = e.project_id
        """,
        *args,
    )
    return _row(record)


async def start_rendering(conn: Conn, export_id: UUID) -> ExportRow | None:
    """queued -> rendering. None if the export isn't "queued"."""
    return await _update(conn, "state = 'rendering', error = NULL", "id = $1 AND state = 'queued'", export_id)


@dataclass(frozen=True, slots=True)
class ReadyFacts:
    storage_key: str
    vtt_key: str
    captions_key: str | None
    duration_ms: int
    size_bytes: int
    width: int | None
    height: int | None


async def mark_ready(conn: Conn, export_id: UUID, facts: ReadyFacts) -> ExportRow | None:
    """rendering -> ready, setting every key and file fact in this one UPDATE (C10).

    None if the export isn't "rendering". The `exports_ready_has_file` check rejects a
    row missing any key the export's format and captions call for.
    """
    return await _update(
        conn,
        """state = 'ready', storage_key = $2, vtt_key = $3, captions_key = $4, duration_ms = $5,
           size_bytes = $6, width = $7, height = $8, error = NULL""",
        "id = $1 AND state = 'rendering'",
        export_id,
        facts.storage_key,
        facts.vtt_key,
        facts.captions_key,
        facts.duration_ms,
        facts.size_bytes,
        facts.width,
        facts.height,
    )


async def mark_failed(conn: Conn, export_id: UUID, error: str) -> ExportRow | None:
    """queued or rendering -> failed, with a user-safe error. None if ready or already failed."""
    return await _update(
        conn,
        "state = 'failed', error = $2",
        "id = $1 AND state IN ('queued', 'rendering')",
        export_id,
        error,
    )


async def export_id_of_job(conn: Conn, job_id: UUID) -> UUID | None:
    """The export an `export` job renders (its payload's export_id), if valid."""
    raw = await conn.fetchval("SELECT payload->>'export_id' FROM jobs WHERE id = $1", job_id)
    try:
        return UUID(raw) if raw is not None else None
    except ValueError:
        return None


@dataclass(frozen=True, slots=True)
class RenderWord:
    """A transcript word: fits both `cutline_core.timeline.Word` uses and captions.SourceWord."""

    index: int
    text: str
    start_ms: int
    end_ms: int

    def timing(self) -> Word:
        return Word(index=self.index, start_ms=self.start_ms, end_ms=self.end_ms)


@dataclass(frozen=True, slots=True)
class RenderInput:
    """Everything an export renders from: the pinned edit, its transcript's words, the media."""

    cuts: list[Cut]
    transcript_id: UUID | None
    words: list[RenderWord]
    media_id: UUID
    media_state: str
    media_storage_key: str
    media_duration_ms: int | None
    media_size_bytes: int
    media_has_video: bool | None


async def render_input(conn: Conn, project_id: UUID, revision: int) -> RenderInput | None:
    """The edit `revision` of the project, the words of its pinned transcript, and the media.

    None if the edit or the media is missing. `words` is empty when the edit has no
    pinned transcript (`transcript_id` is None); the caller refuses that.
    """
    edit = await conn.fetchrow(
        "SELECT transcript_id, cuts::text AS cuts FROM edits WHERE project_id = $1 AND revision = $2",
        project_id,
        revision,
    )
    media = await conn.fetchrow(
        """SELECT id, state, storage_key, duration_ms, size_bytes, has_video
           FROM media WHERE project_id = $1""",
        project_id,
    )
    if edit is None or media is None:
        return None
    transcript_id: UUID | None = edit["transcript_id"]
    words: list[RenderWord] = []
    if transcript_id is not None:
        rows = await conn.fetch(
            "SELECT idx, text, start_ms, end_ms FROM words WHERE transcript_id = $1 ORDER BY idx",
            transcript_id,
        )
        words = [RenderWord(r["idx"], r["text"], r["start_ms"], r["end_ms"]) for r in rows]
    return RenderInput(
        cuts=_CUTS.validate_json(edit["cuts"]),
        transcript_id=transcript_id,
        words=words,
        media_id=media["id"],
        media_state=media["state"],
        media_storage_key=media["storage_key"],
        media_duration_ms=media["duration_ms"],
        media_size_bytes=media["size_bytes"],
        media_has_video=media["has_video"],
    )


async def fail_stuck(conn: Conn, error: str, *, limit: int = 100) -> list[ExportRow]:
    """Backstop for C10 liveness: fail exports whose job is dead or missing.

    The api inserts the export and enqueues its job (dedupe key `export:<id>`) in one
    transaction, so a queued or rendering export with no live job never moves again.
    Rows locked by a running handler are skipped and looked at next time.
    """
    records = await conn.fetch(
        f"""
        WITH stuck AS (
            SELECT e.id, e.state FROM exports e
            WHERE e.state IN ('queued', 'rendering')
              AND NOT EXISTS (
                  SELECT 1 FROM jobs j
                  WHERE j.dedupe_key = 'export:' || e.id::text AND j.state <> 'dead')
            ORDER BY e.updated_at
            LIMIT {int(limit)}
            FOR UPDATE OF e SKIP LOCKED
        ), e AS (
            UPDATE exports SET state = 'failed', error = $1
            FROM stuck WHERE exports.id = stuck.id AND exports.state = stuck.state
            RETURNING exports.*
        )
        SELECT {_COLUMNS} FROM e JOIN projects p ON p.id = e.project_id
        """,
        error,
    )
    return [ExportRow(**dict(r)) for r in records]
