from __future__ import annotations

from datetime import datetime
from uuid import UUID

from pydantic import Field

from cutline_core.models.common import ApiModel
from cutline_core.models.media import MediaState


class ProjectCreate(ApiModel):
    title: str = Field(min_length=1, max_length=200)


class ProjectUpdate(ApiModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)


class Project(ApiModel):
    id: UUID
    title: str
    created_at: datetime
    updated_at: datetime
    media_id: UUID | None = None
    media_state: MediaState | None = None


class ProjectList(ApiModel):
    items: list[Project]
    next_cursor: str | None = None
