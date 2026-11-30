"""Integration fixes: a real 'completing' media state, part size, pinned edits, job progress.

- media.state gains 'completing': an upload whose completion a request has claimed.
  media.claim_token holds that request's token (set exactly while completing), so
  every later transition is conditional on still holding the claim, and updated_at
  dates the claim so a stale one can be taken over. It replaces the 0001-era marker
  `error = 'completing:<token>'` on an 'uploading' row (migrated both ways).
- media.part_size_bytes: the part size chosen at upload init, so the part count never
  depends on a setting that changed since. Nullable for rows created before 0002.
- edits.transcript_id: the exact transcript the cuts index into. Nullable because rows
  saved before 0002 are backfilled from base_transcript_version and may find none;
  revision 0 is never stored. No ON DELETE action: a transcript with edits pinned to
  it can't be deleted on its own (deleting the project removes both).
- jobs.progress: 0..1, set by long jobs (transcribe) while running.

Revision ID: 0002
Revises: 0001
Create Date: 2026-11-29
"""

from __future__ import annotations

from alembic import op

revision: str = "0002"
down_revision: str | None = "0001"
branch_labels: str | None = None
depends_on: str | None = None


UPGRADE: list[str] = [
    """
        ALTER TABLE media DROP CONSTRAINT media_state_check
    """,
    """
        ALTER TABLE media ADD CONSTRAINT media_state_check CHECK (
            state IN ('uploading', 'completing', 'uploaded', 'probing', 'transcribing', 'ready', 'failed')
        )
    """,
    """
        ALTER TABLE media
            ADD COLUMN claim_token text,
            ADD COLUMN part_size_bytes bigint CHECK (part_size_bytes > 0)
    """,
    """
        -- The old claim marker becomes the new state (updated_at is bumped by the trigger,
        -- so a migrated claim gets a fresh TTL).
        UPDATE media SET state = 'completing', claim_token = substr(error, 12), error = NULL
        WHERE state = 'uploading' AND error LIKE 'completing:%'
    """,
    """
        ALTER TABLE media ADD CONSTRAINT media_claim_iff_completing CHECK (
            (state = 'completing') = (claim_token IS NOT NULL)
        )
    """,
    """
        ALTER TABLE edits ADD COLUMN transcript_id uuid REFERENCES transcripts (id)
    """,
    """
        UPDATE edits e SET transcript_id = t.id
        FROM media m JOIN transcripts t ON t.media_id = m.id
        WHERE m.project_id = e.project_id AND t.version = e.base_transcript_version
    """,
    """
        CREATE INDEX edits_transcript_id_idx ON edits (transcript_id)
    """,
    """
        ALTER TABLE jobs ADD COLUMN progress real CHECK (progress >= 0 AND progress <= 1)
    """,
]

DOWNGRADE: list[str] = [
    """
        ALTER TABLE jobs DROP COLUMN progress
    """,
    """
        ALTER TABLE edits DROP COLUMN transcript_id
    """,
    """
        ALTER TABLE media DROP CONSTRAINT media_claim_iff_completing
    """,
    """
        UPDATE media SET state = 'uploading', error = 'completing:' || claim_token
        WHERE state = 'completing'
    """,
    """
        ALTER TABLE media DROP COLUMN claim_token, DROP COLUMN part_size_bytes
    """,
    """
        ALTER TABLE media DROP CONSTRAINT media_state_check
    """,
    """
        ALTER TABLE media ADD CONSTRAINT media_state_check CHECK (
            state IN ('uploading', 'uploaded', 'probing', 'transcribing', 'ready', 'failed')
        )
    """,
]


def upgrade() -> None:
    for statement in UPGRADE:
        op.execute(statement)


def downgrade() -> None:
    for statement in DOWNGRADE:
        op.execute(statement)
