"""Phase 3: export file facts, the edit's WebVTT, and share links that point at an export.

- exports gains the rendered file's width, height and size_bytes, and vtt_key: the
  WebVTT of the edit that every export writes (the share page plays it), whatever the
  user chose for captions. captions_key stays the user-facing sidecar (vtt or srt).
- C10 is tightened: a ready export has its file, its duration and size, its edit.vtt,
  its sidecar exactly when the user asked for one (vtt or srt), and a picture size
  when it is an mp4. Ready rows from before 0003 that don't meet it (none in practice:
  no export was ever rendered) are marked failed rather than left lying.
- share_links.export_id (NOT NULL): a share link plays one rendered export, never the
  source. The composite FK (export_id, project_id, revision) -> exports makes the
  database refuse a link whose export belongs to another project or revision; ON
  DELETE CASCADE removes links with their export. That the export is ready when the
  link is created is checked by the api. Existing links (none in practice) are pointed
  at the newest ready export of their revision, and deleted if there is none.
- Revoked links stay in the table, with revoked_at set.

Revision ID: 0003
Revises: 0002
Create Date: 2026-11-30
"""

from __future__ import annotations

from alembic import op

revision: str = "0003"
down_revision: str | None = "0002"
branch_labels: str | None = None
depends_on: str | None = None


UPGRADE: list[str] = [
    """
        ALTER TABLE exports
            ADD COLUMN width       integer CHECK (width > 0),
            ADD COLUMN height      integer CHECK (height > 0),
            ADD COLUMN size_bytes  bigint CHECK (size_bytes > 0),
            ADD COLUMN vtt_key     text,
            ADD CONSTRAINT exports_vtt_key_key UNIQUE (vtt_key),
            ADD CONSTRAINT exports_captions_key_key UNIQUE (captions_key)
    """,
    """
        UPDATE exports
        SET state = 'failed', error = 'Export predates the file checks; export again'
        WHERE state = 'ready'
    """,
    """
        ALTER TABLE exports DROP CONSTRAINT exports_ready_has_file
    """,
    """
        -- C10: a ready export always has every file it promises.
        ALTER TABLE exports ADD CONSTRAINT exports_ready_has_file CHECK (
            state <> 'ready' OR (
                storage_key IS NOT NULL
                AND vtt_key IS NOT NULL
                AND duration_ms IS NOT NULL
                AND size_bytes IS NOT NULL
                AND (captions_key IS NOT NULL) = (captions IN ('vtt', 'srt'))
                AND (format <> 'mp4' OR (width IS NOT NULL AND height IS NOT NULL))
            )
        )
    """,
    """
        -- The target of share_links' composite FK (id alone is already unique).
        ALTER TABLE exports ADD CONSTRAINT exports_id_project_revision_key UNIQUE (id, project_id, revision)
    """,
    """
        ALTER TABLE share_links ADD COLUMN export_id uuid
    """,
    """
        UPDATE share_links s SET export_id = (
            SELECT e.id FROM exports e
            WHERE e.project_id = s.project_id AND e.revision = s.revision AND e.state = 'ready'
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT 1
        )
    """,
    """
        DELETE FROM share_links WHERE export_id IS NULL
    """,
    """
        ALTER TABLE share_links
            ALTER COLUMN export_id SET NOT NULL,
            ADD CONSTRAINT share_links_export_fkey FOREIGN KEY (export_id, project_id, revision)
                REFERENCES exports (id, project_id, revision) ON DELETE CASCADE
    """,
    """
        CREATE INDEX share_links_export_id_idx ON share_links (export_id)
    """,
]

DOWNGRADE: list[str] = [
    """
        ALTER TABLE share_links DROP COLUMN export_id
    """,
    """
        ALTER TABLE exports DROP CONSTRAINT exports_id_project_revision_key
    """,
    """
        ALTER TABLE exports DROP CONSTRAINT exports_ready_has_file
    """,
    """
        ALTER TABLE exports ADD CONSTRAINT exports_ready_has_file CHECK (
            state <> 'ready' OR (storage_key IS NOT NULL AND duration_ms IS NOT NULL)
        )
    """,
    """
        ALTER TABLE exports
            DROP CONSTRAINT exports_captions_key_key,
            DROP COLUMN vtt_key,
            DROP COLUMN size_bytes,
            DROP COLUMN height,
            DROP COLUMN width
    """,
]


def upgrade() -> None:
    for statement in UPGRADE:
        op.execute(statement)


def downgrade() -> None:
    for statement in DOWNGRADE:
        op.execute(statement)
