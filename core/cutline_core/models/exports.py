"""Exports: a rendered file of one saved edit revision.

Data flow (docs/export-and-share.md): the api inserts an `exports` row (queued) and
enqueues one `export` job whose payload is `ExportJobPayload`; the worker renders the
kept ranges, uploads every object under the keys in cutline_core.storage_keys, and only
then flips the row to `ready` in one UPDATE that sets every key and the file facts at
once (C10: the database refuses a ready row without its files).

A ready export is final: its objects and columns never change again, which is what lets
a share link point at it.
"""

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
    """An export as the owner sees it. The file facts are null until it is ready.

    The internal `vtt_key` (the WebVTT of the edit the share page plays) is never exposed
    here; neither are storage keys. Downloads go through ExportDownload.
    """

    id: UUID
    project_id: UUID
    revision: int
    format: ExportFormat
    captions: CaptionMode
    aspect: AspectRatio
    state: ExportState
    duration_ms: int | None = Field(default=None, description="Duration of the rendered file")
    width: int | None = Field(default=None, description="Rendered picture width (mp4 only)")
    height: int | None = Field(default=None, description="Rendered picture height (mp4 only)")
    size_bytes: int | None = Field(default=None, description="Size of the rendered file")
    error: str | None = None
    job_id: UUID | None = Field(
        default=None, description="The render job, so a client can follow its JobEvent progress"
    )
    created_at: datetime
    updated_at: datetime


class ExportList(ApiModel):
    """A project's exports, newest first."""

    items: list[Export]


class ExportDownload(ApiModel):
    media_url: str
    captions_url: str | None = None
    expires_at: datetime


EXPORT_JOB_KIND: Literal["export"] = "export"


class ExportJobPayload(ApiModel):
    """The payload of an `export` job, exactly `{"export_id": "<uuid>"}`.

    The worker reads everything else (project, revision, format, captions, aspect) from
    the `exports` row, so the job can't disagree with what the owner sees. Enqueue it with
    `dedupe_key=export_job_dedupe_key(export_id)` so one export is rendered by one job (C2).
    Not part of the HTTP contract.
    """

    export_id: UUID

    def to_payload(self) -> dict[str, str]:
        return {"export_id": str(self.export_id)}


def export_job_dedupe_key(export_id: UUID) -> str:
    return f"export:{export_id}"
