from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field

from cutline_core.models.common import ApiModel, Ms, StrictNonNegInt, StrictPosInt

# "completing": a request is finishing the multipart upload (the client shows "Finishing...").
MediaState = Literal["uploading", "completing", "uploaded", "probing", "transcribing", "ready", "failed"]

# What the client says it is uploading. The worker re-checks with ffprobe (C7).
PartNumber = Annotated[int, Field(strict=True, ge=1, le=10000)]

UploadMime = Literal[
    "video/mp4",
    "video/quicktime",
    "audio/mp4",
    "audio/x-m4a",
    "audio/mpeg",
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
]


class UploadInitRequest(ApiModel):
    filename: str = Field(min_length=1, max_length=255)
    size_bytes: StrictPosInt
    mime: UploadMime


class UploadInitResponse(ApiModel):
    media_id: UUID
    upload_id: str
    part_size_bytes: int
    part_count: int
    expires_at: datetime


class PartUrlsRequest(ApiModel):
    part_numbers: list[PartNumber] = Field(min_length=1, max_length=100)


class PartUrl(ApiModel):
    part_number: int
    url: str


class PartUrlsResponse(ApiModel):
    parts: list[PartUrl]
    expires_at: datetime


class CompletedPart(ApiModel):
    part_number: PartNumber
    etag: str = Field(min_length=1, max_length=200)


class UploadCompleteRequest(ApiModel):
    parts: list[CompletedPart] = Field(min_length=1, max_length=10000)


class Media(ApiModel):
    id: UUID
    project_id: UUID
    state: MediaState
    original_filename: str
    mime: str
    size_bytes: int
    duration_ms: int | None = None
    sample_rate: int | None = None
    has_video: bool | None = None
    width: int | None = None
    height: int | None = None
    playback_url: str | None = Field(default=None, description="Presigned GET URL, present once uploaded")
    peaks_url: str | None = Field(
        default=None, description="Presigned GET URL of the peaks file, once computed"
    )
    error: str | None = None
    created_at: datetime
    updated_at: datetime


class UploadCompleteResponse(ApiModel):
    media: Media
    job_id: UUID


class TranscriptWord(ApiModel):
    index: StrictNonNegInt
    text: str
    start_ms: Ms
    end_ms: Ms
    confidence: float | None = None
    speaker: str | None = None


class Transcript(ApiModel):
    id: UUID
    media_id: UUID
    version: int
    model: str
    language: str | None = None
    words: list[TranscriptWord]
    created_at: datetime
