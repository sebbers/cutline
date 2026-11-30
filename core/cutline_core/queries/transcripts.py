"""SQL for transcripts and words, written by the transcribe job. Owned by Track C.

A transcript and every one of its words are inserted in one transaction, keyed on
the job id (`transcripts.job_id` is unique), so a crash leaves nothing behind (C10)
and a rerun of the same job finds the existing row instead of adding a version (C2).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID

import asyncpg


@dataclass(frozen=True, slots=True)
class WordRow:
    index: int
    text: str
    start_ms: int
    end_ms: int
    confidence: float | None


@dataclass(frozen=True, slots=True)
class TranscriptRow:
    id: UUID
    media_id: UUID
    version: int
    model: str
    language: str | None
    job_id: UUID | None


async def get_by_job(conn: asyncpg.Connection, job_id: UUID) -> TranscriptRow | None:
    record = await conn.fetchrow(
        "SELECT id, media_id, version, model, language, job_id FROM transcripts WHERE job_id = $1",
        job_id,
    )
    return None if record is None else TranscriptRow(**dict(record))


async def list_for_media(conn: asyncpg.Connection, media_id: UUID) -> list[TranscriptRow]:
    records = await conn.fetch(
        """SELECT id, media_id, version, model, language, job_id FROM transcripts
           WHERE media_id = $1 ORDER BY version""",
        media_id,
    )
    return [TranscriptRow(**dict(r)) for r in records]


async def insert_with_words(
    conn: asyncpg.Connection,
    *,
    media_id: UUID,
    job_id: UUID,
    model: str,
    language: str | None,
    words: Sequence[WordRow],
) -> tuple[TranscriptRow, bool]:
    """Insert the next transcript version and all its words. Returns (row, created).

    Must run inside a transaction. It locks the media row first, so two jobs for
    the same media can't pick the same version and a rerun of the same job waits
    for the first and then finds its row. If a transcript for `job_id` exists,
    nothing is written and that row is returned with created=False.
    """
    if not conn.is_in_transaction():
        raise RuntimeError("insert_with_words must run inside a transaction")
    await conn.execute("SELECT 1 FROM media WHERE id = $1 FOR UPDATE", media_id)
    existing = await get_by_job(conn, job_id)
    if existing is not None:
        return existing, False
    record = await conn.fetchrow(
        """
        INSERT INTO transcripts (media_id, version, model, language, job_id)
        SELECT $1, COALESCE(MAX(version), 0) + 1, $2, $3, $4 FROM transcripts WHERE media_id = $1
        RETURNING id, media_id, version, model, language, job_id
        """,
        media_id,
        model,
        language,
        job_id,
    )
    assert record is not None
    row = TranscriptRow(**dict(record))
    if words:
        await conn.copy_records_to_table(
            "words",
            records=[(row.id, w.index, w.text, w.start_ms, w.end_ms, w.confidence) for w in words],
            columns=["transcript_id", "idx", "text", "start_ms", "end_ms", "confidence"],
        )
    return row, True


async def get_words(conn: asyncpg.Connection, transcript_id: UUID) -> list[WordRow]:
    records = await conn.fetch(
        """SELECT idx AS index, text, start_ms, end_ms, confidence FROM words
           WHERE transcript_id = $1 ORDER BY idx""",
        transcript_id,
    )
    return [WordRow(**dict(r)) for r in records]
