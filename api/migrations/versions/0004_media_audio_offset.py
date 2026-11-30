"""The audio offset: where the audio starts on the container clock.

Every stored time (words, peaks, duration_ms, kept ranges) is milliseconds from the
container start, which is what ffmpeg's filter graph and the browser's currentTime count
from (docs/timeline.md, "Clock"). The worker's decodes pad a late audio start with
silence; probe records how late it was, for debugging and support. It is refused above
10 s (the worker fails the media with a clear message), so the check here is a backstop.
NULL for media probed before 0004.

Revision ID: 0004
Revises: 0003
Create Date: 2026-11-30
"""

from __future__ import annotations

from alembic import op

revision: str = "0004"
down_revision: str | None = "0003"
branch_labels: str | None = None
depends_on: str | None = None


UPGRADE: list[str] = [
    """
        ALTER TABLE media
            ADD COLUMN audio_offset_ms integer
                CONSTRAINT media_audio_offset_ms_range CHECK (audio_offset_ms BETWEEN 0 AND 10000)
    """,
]

DOWNGRADE: list[str] = [
    """
        ALTER TABLE media DROP COLUMN audio_offset_ms
    """,
]


def upgrade() -> None:
    for statement in UPGRADE:
        op.execute(statement)


def downgrade() -> None:
    for statement in DOWNGRADE:
        op.execute(statement)
