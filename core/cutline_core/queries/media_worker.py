"""SQL the worker runs on media rows (probe, peaks, transcribe). Owned by Track C.

Track A owns `queries/media.py` (the api side). Every state change here is
conditional on the state it moves from, so a job that runs twice can't move a row
backwards or out of "failed".
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

import asyncpg

from cutline_core.media import ProbeResult
from cutline_core.models.media import Media, MediaState

_COLUMNS = """
    m.id, m.project_id, p.owner_id, m.state, m.storage_key, m.original_filename, m.mime,
    m.size_bytes, m.duration_ms, m.sample_rate, m.has_video, m.width, m.height,
    m.peaks_key, m.error, m.created_at, m.updated_at
"""


@dataclass(frozen=True, slots=True)
class MediaRow:
    id: UUID
    project_id: UUID
    owner_id: UUID
    state: MediaState
    storage_key: str
    original_filename: str
    mime: str
    size_bytes: int
    duration_ms: int | None
    sample_rate: int | None
    has_video: bool | None
    width: int | None
    height: int | None
    peaks_key: str | None
    error: str | None
    created_at: datetime
    updated_at: datetime

    def to_model(self, *, playback_url: str | None, peaks_url: str | None) -> Media:
        return Media(
            id=self.id,
            project_id=self.project_id,
            state=self.state,
            original_filename=self.original_filename,
            mime=self.mime,
            size_bytes=self.size_bytes,
            duration_ms=self.duration_ms,
            sample_rate=self.sample_rate,
            has_video=self.has_video,
            width=self.width,
            height=self.height,
            playback_url=playback_url,
            peaks_url=peaks_url,
            error=self.error,
            created_at=self.created_at,
            updated_at=self.updated_at,
        )


def _row(record: asyncpg.Record | None) -> MediaRow | None:
    return None if record is None else MediaRow(**dict(record))


async def get_media(conn: asyncpg.Connection, media_id: UUID, *, for_update: bool = False) -> MediaRow | None:
    """The media row with its owner. `for_update` locks the media row (not the project)."""
    lock = "FOR UPDATE OF m" if for_update else ""
    record = await conn.fetchrow(
        f"SELECT {_COLUMNS} FROM media m JOIN projects p ON p.id = m.project_id WHERE m.id = $1 {lock}",
        media_id,
    )
    return _row(record)


async def _update(conn: asyncpg.Connection, sql_set: str, where: str, *args: object) -> MediaRow | None:
    record = await conn.fetchrow(
        f"""
        WITH m AS (
            UPDATE media SET {sql_set} WHERE {where} RETURNING *
        )
        SELECT {_COLUMNS} FROM m JOIN projects p ON p.id = m.project_id
        """,
        *args,
    )
    return _row(record)


async def start_probing(conn: asyncpg.Connection, media_id: UUID) -> MediaRow | None:
    """uploaded -> probing. None if the media isn't in "uploaded"."""
    return await _update(conn, "state = 'probing'", "id = $1 AND state = 'uploaded'", media_id)


async def finish_probe(conn: asyncpg.Connection, media_id: UUID, probe: ProbeResult) -> MediaRow | None:
    """Write the probe fields and move probing -> transcribing. None if not "probing"."""
    return await _update(
        conn,
        """state = 'transcribing', duration_ms = $2, sample_rate = $3, has_video = $4,
           width = $5, height = $6, error = NULL""",
        "id = $1 AND state = 'probing'",
        media_id,
        probe.duration_ms,
        probe.sample_rate,
        probe.has_video,
        probe.width if probe.has_video else None,
        probe.height if probe.has_video else None,
    )


async def mark_failed(conn: asyncpg.Connection, media_id: UUID, error: str) -> MediaRow | None:
    """Any non-ready state -> failed, with a user-safe error. None if already ready/failed."""
    return await _update(
        conn,
        "state = 'failed', error = $2",
        "id = $1 AND state NOT IN ('ready', 'failed')",
        media_id,
        error,
    )


async def mark_ready(conn: asyncpg.Connection, media_id: UUID) -> MediaRow | None:
    """transcribing -> ready. None if the media isn't "transcribing"."""
    return await _update(conn, "state = 'ready'", "id = $1 AND state = 'transcribing'", media_id)


async def set_peaks_key(conn: asyncpg.Connection, media_id: UUID, key: str) -> MediaRow | None:
    """Record the peaks object. Leaves the state alone; skipped for failed media."""
    return await _update(conn, "peaks_key = $2", "id = $1 AND state <> 'failed'", media_id, key)
