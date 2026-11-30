"""Presigned multipart upload, media and transcript reads. Owned by Track A (API core)."""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import APIRouter, status

from cutline_api.errors import NOT_IMPLEMENTED, OWNED, not_implemented
from cutline_api.routes.auth import CurrentUser
from cutline_core.models import (
    Media,
    PartUrlsRequest,
    PartUrlsResponse,
    Transcript,
    UploadCompleteRequest,
    UploadCompleteResponse,
    UploadInitRequest,
    UploadInitResponse,
)

router = APIRouter(prefix="/v1", tags=["media"], responses=NOT_IMPLEMENTED)

_CONFLICT: dict[int | str, dict[str, Any]] = {
    409: {"description": "The project already has media, or the upload is not in progress"}
}


@router.post(
    "/projects/{project_id}/media",
    status_code=status.HTTP_201_CREATED,
    summary="Start a presigned multipart upload",
    description="The server generates the object key (C7). Size and duration are re-checked by ffprobe.",
    responses={**OWNED, **_CONFLICT, 413: {"description": "Larger than the upload limit"}},
)
async def init_upload(user: CurrentUser, project_id: UUID, body: UploadInitRequest) -> UploadInitResponse:
    del user, project_id, body
    not_implemented()


@router.post(
    "/media/{media_id}/upload/parts",
    summary="Presigned PUT URLs for upload parts",
    responses={**OWNED, **_CONFLICT},
)
async def upload_part_urls(user: CurrentUser, media_id: UUID, body: PartUrlsRequest) -> PartUrlsResponse:
    del user, media_id, body
    not_implemented()


@router.post(
    "/media/{media_id}/upload/complete",
    summary="Finish the multipart upload and queue the probe job",
    responses={**OWNED, **_CONFLICT},
)
async def complete_upload(
    user: CurrentUser, media_id: UUID, body: UploadCompleteRequest
) -> UploadCompleteResponse:
    del user, media_id, body
    not_implemented()


@router.get("/media/{media_id}", summary="Get media and its processing state", responses=OWNED)
async def get_media(user: CurrentUser, media_id: UUID) -> Media:
    del user, media_id
    not_implemented()


@router.get(
    "/media/{media_id}/transcript",
    summary="The latest transcript with word timings",
    responses=OWNED,
)
async def get_transcript(user: CurrentUser, media_id: UUID) -> Transcript:
    del user, media_id
    not_implemented()
