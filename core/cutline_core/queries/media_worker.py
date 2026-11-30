"""SQL the worker runs on media rows (probe, peaks, transcribe). Owned by Track C.

Track A owns `queries/media.py` (the api side). Every state change here is
conditional on the state it moves from, so a job that runs twice can't move a row
backwards or out of "failed".
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

import asyncpg

from cutline_core.db import Conn
from cutline_core.media import ProbeResult
from cutline_core.models.media import Media, MediaState

_COLUMNS = """
    m.id, m.project_id, p.owner_id, m.state, m.storage_key, m.original_filename, m.mime,
    m.size_bytes, m.duration_ms, m.sample_rate, m.has_video, m.width, m.height,
    m.peaks_key, m.error, m.created_at, m.updated_at, m.audio_offset_ms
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
    # Where the audio starts on the container clock (docs/timeline.md, "Clock"); not in the api model.
    audio_offset_ms: int | None = None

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


async def get_media(conn: Conn, media_id: UUID, *, for_update: bool = False) -> MediaRow | None:
    """The media row with its owner. `for_update` locks the media row (not the project)."""
    lock = "FOR UPDATE OF m" if for_update else ""
    record = await conn.fetchrow(
        f"SELECT {_COLUMNS} FROM media m JOIN projects p ON p.id = m.project_id WHERE m.id = $1 {lock}",
        media_id,
    )
    return _row(record)


async def _update(conn: Conn, sql_set: str, where: str, *args: object) -> MediaRow | None:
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


async def start_probing(conn: Conn, media_id: UUID) -> MediaRow | None:
    """uploaded -> probing. None if the media isn't in "uploaded"."""
    return await _update(conn, "state = 'probing'", "id = $1 AND state = 'uploaded'", media_id)


async def finish_probe(conn: Conn, media_id: UUID, probe: ProbeResult) -> MediaRow | None:
    """Write the probe fields and move probing -> transcribing. None if not "probing"."""
    return await _update(
        conn,
        """state = 'transcribing', duration_ms = $2, sample_rate = $3, has_video = $4,
           width = $5, height = $6, audio_offset_ms = $7, size_bytes = $8, error = NULL""",
        "id = $1 AND state = 'probing'",
        media_id,
        probe.duration_ms,
        probe.sample_rate,
        probe.has_video,
        probe.width if probe.has_video else None,
        probe.height if probe.has_video else None,
        probe.audio_offset_ms,
        probe.size_bytes,  # the stored file's real size (a remux at probe may change it)
    )


async def mark_failed(conn: Conn, media_id: UUID, error: str) -> MediaRow | None:
    """Any worker-side state -> failed, with a user-safe error.

    None if the media is ready, failed, or 'completing' (an api request holds the upload
    claim then; the worker never touches it).
    """
    return await _update(
        conn,
        "state = 'failed', error = $2",
        "id = $1 AND state NOT IN ('ready', 'failed', 'completing')",
        media_id,
        error,
    )


async def mark_ready(conn: Conn, media_id: UUID) -> MediaRow | None:
    """transcribing -> ready. None if the media isn't "transcribing"."""
    return await _update(conn, "state = 'ready'", "id = $1 AND state = 'transcribing'", media_id)


async def set_peaks_key(conn: Conn, media_id: UUID, key: str) -> MediaRow | None:
    """Record the peaks object. Leaves the state alone; skipped for failed media."""
    return await _update(conn, "peaks_key = $2", "id = $1 AND state <> 'failed'", media_id, key)


async def media_id_of_job(conn: Conn, job_id: UUID) -> UUID | None:
    """The media a probe/transcribe/peaks job works on (its payload's media_id), if valid."""
    raw = await conn.fetchval("SELECT payload->>'media_id' FROM jobs WHERE id = $1", job_id)
    try:
        return UUID(raw) if raw is not None else None
    except ValueError:
        return None


async def fail_if_in(conn: Conn, media_id: UUID, states: Sequence[MediaState], error: str) -> MediaRow | None:
    """Mark the media failed only if it is in one of `states`. None if it isn't."""
    return await _update(
        conn,
        "state = 'failed', error = $2",
        "id = $1 AND state = ANY($3::text[])",
        media_id,
        error,
        list(states),
    )


async def fail_stuck(conn: Conn, errors: Mapping[str, str], *, limit: int = 100) -> list[MediaRow]:
    """Backstop for C10 liveness: fail media whose job is dead or missing.

    The api (upload complete) and the probe handler enqueue these jobs with exactly
    these dedupe keys, in the same transaction as the state change, so media in one of
    these states with no live job will never move again.

    Media in "uploaded"/"probing" needs a live `probe:<id>` job and media in
    "transcribing" a live `transcribe:<id>` job ("live" = not dead). `errors` maps the
    job kind ("probe", "transcribe") to the user-safe message. Rows locked by a
    running handler are skipped and looked at again next time.
    """
    records = await conn.fetch(
        f"""
        WITH stuck AS (
            SELECT m.id, m.state FROM media m
            WHERE m.state IN ('uploaded', 'probing', 'transcribing')
              AND NOT EXISTS (
                  SELECT 1 FROM jobs j
                  WHERE j.dedupe_key = (CASE WHEN m.state = 'transcribing' THEN 'transcribe:'
                                             ELSE 'probe:' END) || m.id::text
                    AND j.state <> 'dead')
            ORDER BY m.updated_at
            LIMIT {int(limit)}
            FOR UPDATE OF m SKIP LOCKED
        ), m AS (
            UPDATE media SET state = 'failed',
                error = CASE WHEN media.state = 'transcribing' THEN $2 ELSE $1 END
            FROM stuck WHERE media.id = stuck.id AND media.state = stuck.state
            RETURNING media.*
        )
        SELECT {_COLUMNS} FROM m JOIN projects p ON p.id = m.project_id
        """,
        errors["probe"],
        errors["transcribe"],
    )
    return [MediaRow(**dict(r)) for r in records]


async def revert_stale_claims(conn: Conn, *, ttl_s: int, limit: int = 100) -> list[MediaRow]:
    """completing -> uploading for claims older than `ttl_s` (the request that held it died).

    The client can then retry the completion or Start over. Clears claim_token.
    """
    records = await conn.fetch(
        f"""
        WITH stale AS (
            SELECT id FROM media
            WHERE state = 'completing' AND updated_at < now() - make_interval(secs => $1::float8)
            ORDER BY updated_at
            LIMIT {int(limit)}
            FOR UPDATE SKIP LOCKED
        ), m AS (
            UPDATE media SET state = 'uploading', claim_token = NULL
            FROM stale WHERE media.id = stale.id AND media.state = 'completing'
            RETURNING media.*
        )
        SELECT {_COLUMNS} FROM m JOIN projects p ON p.id = m.project_id
        """,
        float(ttl_s),
    )
    return [MediaRow(**dict(r)) for r in records]
