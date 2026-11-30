from __future__ import annotations

from datetime import datetime
from typing import Literal, Self
from uuid import UUID

from pydantic import Field, model_validator

from cutline_core.models.common import ApiModel, StrictPosInt

ExportFormat = Literal["mp4", "m4a"]
CaptionMode = Literal["none", "vtt", "srt", "burn_in"]
AspectRatio = Literal["source", "16:9", "9:16"]
ExportState = Literal["queued", "rendering", "ready", "failed"]


class ExportCreate(ApiModel):
    revision: StrictPosInt = Field(
        description="A saved edit revision (>= 1); save an empty edit to export uncut"
    )
    format: ExportFormat
    captions: CaptionMode = "none"
    aspect: AspectRatio = "source"

    @model_validator(mode="after")
    def _audio_has_no_picture(self) -> Self:
        if self.format == "m4a" and (self.captions == "burn_in" or self.aspect != "source"):
            raise ValueError("m4a exports cannot burn in captions or crop")
        return self


class Export(ApiModel):
    id: UUID
    project_id: UUID
    revision: int
    format: ExportFormat
    captions: CaptionMode
    aspect: AspectRatio
    state: ExportState
    duration_ms: int | None = None
    error: str | None = None
    created_at: datetime
    updated_at: datetime


class ExportDownload(ApiModel):
    media_url: str
    captions_url: str | None = None
    expires_at: datetime
