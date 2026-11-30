from __future__ import annotations

from datetime import datetime
from uuid import UUID

from cutline_core.models.common import ApiModel, StrictNonNegInt
from cutline_core.models.edits import Cut
from cutline_core.models.media import TranscriptWord


class ShareLinkCreate(ApiModel):
    revision: StrictNonNegInt


class ShareLink(ApiModel):
    id: UUID
    project_id: UUID
    revision: int
    token: str
    url: str
    created_at: datetime
    revoked_at: datetime | None = None


class ShareLinkList(ApiModel):
    items: list[ShareLink]


class PublicMedia(ApiModel):
    playback_url: str
    mime: str
    duration_ms: int
    has_video: bool
    width: int | None = None
    height: int | None = None
    peaks_url: str | None = None


class PublicShare(ApiModel):
    """What an anonymous viewer gets. The client builds the kept timeline from words + cuts."""

    title: str
    revision: int
    media: PublicMedia
    words: list[TranscriptWord]
    cuts: list[Cut]
