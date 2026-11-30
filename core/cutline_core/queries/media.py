"""SQL for media, and reads of transcripts and words. Owned by Track A (API core).

Lookups by media id join the project and take the owner id, so media in someone
else's project reads as missing (C8).

Lock order: any transaction that locks a media row and then writes rows referencing the
project (media, jobs) first takes `projects_q.lock_owned_project` (FOR KEY SHARE), the same
order as deleting a project (project, then the media through the cascade). Otherwise a
delete racing an upload completion deadlocks.

Completing an upload runs S3 calls, so it never holds a transaction open across them.
Instead it claims the row: with no 'completing' state in the schema, the claim is the
`error` column set to `completing:<token>` while the state stays 'uploading'. The token
makes every later transition conditional on still holding the claim, and `updated_at`
(set by the trigger) dates it, so a claim whose request died can be taken over.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

import asyncpg
from asyncpg.pool import PoolConnectionProxy

from cutline_core.models.media import MediaState, Transcript, TranscriptWord
from cutline_core.timeline import Word

# A connection (plain or from the pool), or the pool itself for single statements.
Conn = asyncpg.Connection | PoolConnectionProxy
Executor = Conn | asyncpg.Pool

_COLUMNS = """
    m.id, m.project_id, p.owner_id, m.state, m.storage_key, m.upload_id, m.original_filename,
    m.mime, m.size_bytes, m.duration_ms, m.sample_rate, m.has_video, m.width, m.height,
    m.peaks_key, m.error, m.created_at, m.updated_at, now() AS db_now
"""
_FROM = "FROM media m JOIN projects p ON p.id = m.project_id"


@dataclass(frozen=True, slots=True)
class MediaRow:
    """A media row plus its owner. The api turns it into the public `Media` model."""

    id: UUID
    project_id: UUID
    owner_id: UUID
    state: MediaState
    storage_key: str
    upload_id: str | None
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
    db_now: datetime  # the database's clock when read, so deadlines never mix two clocks

    @property
    def public_error(self) -> str | None:
        """`error` without the internal completion claim marker."""
        return None if is_claim(self.error) else self.error

    def claimed_within(self, ttl_s: int) -> bool:
        """A completion claim taken less than `ttl_s` ago is still held."""
        return is_claim(self.error) and (self.db_now - self.updated_at).total_seconds() < ttl_s


CLAIM_PREFIX = "completing:"


def is_claim(error: str | None) -> bool:
    return error is not None and error.startswith(CLAIM_PREFIX)


def _row(r: asyncpg.Record) -> MediaRow:
    return MediaRow(**dict(r.items()))


async def get_owned_media(conn: Executor, *, owner_id: UUID, media_id: UUID) -> MediaRow | None:
    """The media, if its project belongs to `owner_id`."""
    r = await conn.fetchrow(
        f"SELECT {_COLUMNS} {_FROM} WHERE m.id = $1 AND p.owner_id = $2", media_id, owner_id
    )
    return _row(r) if r is not None else None


async def get_project_media(conn: Executor, project_id: UUID) -> MediaRow | None:
    r = await conn.fetchrow(f"SELECT {_COLUMNS} {_FROM} WHERE m.project_id = $1", project_id)
    return _row(r) if r is not None else None


async def lock_project_media(conn: Conn, project_id: UUID) -> MediaRow | None:
    """The project's media row, locked for the rest of the transaction.

    Take the project lock (projects_q.lock_owned_project) first.
    """
    r = await conn.fetchrow(f"SELECT {_COLUMNS} {_FROM} WHERE m.project_id = $1 FOR UPDATE OF m", project_id)
    return _row(r) if r is not None else None


async def delete_media(conn: Conn, media_id: UUID) -> None:
    await conn.execute("DELETE FROM media WHERE id = $1", media_id)


async def insert_uploading_media(
    conn: Conn,
    *,
    media_id: UUID,
    project_id: UUID,
    storage_key: str,
    upload_id: str,
    original_filename: str,
    mime: str,
    size_bytes: int,
) -> MediaRow | None:
    """Insert media in state 'uploading'. None if the project already has media."""
    r = await conn.fetchrow(
        f"""WITH m AS (
                INSERT INTO media (id, project_id, state, storage_key, upload_id, original_filename,
                                   mime, size_bytes)
                VALUES ($1, $2, 'uploading', $3, $4, $5, $6, $7)
                ON CONFLICT (project_id) DO NOTHING
                RETURNING *
            )
            SELECT {_COLUMNS} FROM m JOIN projects p ON p.id = m.project_id""",
        media_id,
        project_id,
        storage_key,
        upload_id,
        original_filename,
        mime,
        size_bytes,
    )
    return _row(r) if r is not None else None


async def claim_completion(
    conn: Executor, *, owner_id: UUID, media_id: UUID, token: str, ttl_s: int
) -> MediaRow | None:
    """Claim an uploading media for completion. None if it isn't claimable.

    One autocommitted UPDATE: it locks the media row only for the statement, so it can't
    take part in a lock cycle. A claim older than `ttl_s` is taken over.
    """
    r = await conn.fetchrow(
        f"""WITH m AS (
                UPDATE media m SET error = $3
                FROM projects p
                WHERE m.id = $1 AND p.id = m.project_id AND p.owner_id = $2
                  AND m.state = 'uploading' AND m.upload_id IS NOT NULL
                  AND (m.error IS NULL OR m.error NOT LIKE '{CLAIM_PREFIX}%'
                       OR m.updated_at < now() - make_interval(secs => $4))
                RETURNING m.*
            )
            SELECT {_COLUMNS} FROM m JOIN projects p ON p.id = m.project_id""",
        media_id,
        owner_id,
        CLAIM_PREFIX + token,
        float(ttl_s),
    )
    return _row(r) if r is not None else None


async def release_claim(conn: Executor, *, media_id: UUID, token: str) -> None:
    """Give the claim back (the upload stays 'uploading', so the client can retry)."""
    await conn.execute(
        "UPDATE media SET error = NULL WHERE id = $1 AND error = $2", media_id, CLAIM_PREFIX + token
    )


async def mark_uploaded(conn: Conn, *, media_id: UUID, size_bytes: int, token: str) -> MediaRow | None:
    """uploading -> uploaded with the real size, if `token` still holds the claim."""
    updated = await conn.fetchval(
        """UPDATE media SET state = 'uploaded', upload_id = NULL, size_bytes = $2, error = NULL
           WHERE id = $1 AND state = 'uploading' AND error = $3 RETURNING id""",
        media_id,
        size_bytes,
        CLAIM_PREFIX + token,
    )
    if updated is None:
        return None
    r = await conn.fetchrow(f"SELECT {_COLUMNS} {_FROM} WHERE m.id = $1", media_id)
    assert r is not None
    return _row(r)


async def mark_upload_failed(conn: Executor, *, media_id: UUID, error: str, token: str) -> bool:
    """uploading -> failed, if `token` still holds the claim."""
    status: str = await conn.execute(
        """UPDATE media SET state = 'failed', upload_id = NULL, error = $2
           WHERE id = $1 AND state = 'uploading' AND error = $3""",
        media_id,
        error,
        CLAIM_PREFIX + token,
    )
    return status != "UPDATE 0"


async def latest_transcript(conn: Executor, media_id: UUID) -> Transcript | None:
    """The highest transcript version of the media with all of its words, or None."""
    t = await conn.fetchrow(
        """SELECT id, media_id, version, model, language, created_at FROM transcripts
           WHERE media_id = $1 ORDER BY version DESC LIMIT 1""",
        media_id,
    )
    if t is None:
        return None
    words = await conn.fetch(
        """SELECT idx, text, start_ms, end_ms, confidence, speaker FROM words
           WHERE transcript_id = $1 ORDER BY idx""",
        t["id"],
    )
    return Transcript(
        id=t["id"],
        media_id=t["media_id"],
        version=t["version"],
        model=t["model"],
        language=t["language"],
        created_at=t["created_at"],
        words=[
            TranscriptWord(
                index=w["idx"],
                text=w["text"],
                start_ms=w["start_ms"],
                end_ms=w["end_ms"],
                confidence=w["confidence"],
                speaker=w["speaker"],
            )
            for w in words
        ],
    )


@dataclass(frozen=True, slots=True)
class TimedTranscript:
    """What the timeline function needs from one transcript version."""

    duration_ms: int | None
    words: list[Word]


async def transcript_timing(conn: Executor, *, project_id: UUID, version: int) -> TimedTranscript | None:
    """Word timings of transcript `version` of the project's media, or None if there is none."""
    t = await conn.fetchrow(
        """SELECT t.id, m.duration_ms FROM transcripts t JOIN media m ON m.id = t.media_id
           WHERE m.project_id = $1 AND t.version = $2""",
        project_id,
        version,
    )
    if t is None:
        return None
    rows = await conn.fetch(
        "SELECT idx, start_ms, end_ms FROM words WHERE transcript_id = $1 ORDER BY idx", t["id"]
    )
    return TimedTranscript(
        duration_ms=t["duration_ms"],
        words=[Word(index=r["idx"], start_ms=r["start_ms"], end_ms=r["end_ms"]) for r in rows],
    )
