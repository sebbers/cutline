from __future__ import annotations

from datetime import datetime
from uuid import UUID

from pydantic import Field

from cutline_core.models.common import ApiModel, Ms, StrictPosInt
from cutline_core.models.media import TranscriptWord


class ShareLinkCreate(ApiModel):
    revision: StrictPosInt = Field(description="A saved edit revision (>= 1)")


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
    """What an anonymous viewer gets: only the edited version.

    The server computes the kept ranges with cutline_core.timeline, and `words` holds
    only the words that survive the edit (source times, original indices), so the text
    of cut words never reaches a viewer. Captions come from the kept words.
    """

    title: str
    revision: int
    media: PublicMedia
    kept: list[tuple[Ms, Ms]] = Field(description="Kept source ranges [start_ms, end_ms), sorted")
    total_ms: Ms
    words: list[TranscriptWord]
