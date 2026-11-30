"""Exports of an edit revision. Owned by Track I (export and share).

Creating an export is one short transaction: lock the project and the saved revision,
check the media, reuse an identical export if there is one, else enqueue the `export`
job and insert the queued row and publish its ExportEvent. A failure anywhere rolls all
of it back. The worker (Track H) renders it (docs/export-and-share.md).

Reuse rule: an export with the same revision, format, captions and aspect that is
queued, rendering or ready is returned instead of a new one (still 201, same body
shape). A failed one is not reused, so asking again retries.

Downloads presign the stored keys with no connection held.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

from fastapi import APIRouter, status

from cutline_api.deps import AppSettings, DbErrorGuard, Pool, StorageDep
from cutline_api.errors import OWNED, ApiError, _error
from cutline_api.routes.auth import CurrentUser
from cutline_core import queue
from cutline_core.models import (
    Export,
    ExportCreate,
    ExportDownload,
    ExportEvent,
    ExportJobPayload,
    ExportList,
    ServerEvent,
)
from cutline_core.models.exports import EXPORT_JOB_KIND, export_job_dedupe_key
from cutline_core.queries import exports as exports_q
from cutline_core.queries import media as media_q
from cutline_core.queries import projects as projects_q

router = APIRouter(prefix="/v1", tags=["exports"], dependencies=[DbErrorGuard])

_CREATE_CONFLICT: dict[int | str, dict[str, Any]] = {
    409: _error(
        "Media not ready, the revision does not exist, an mp4 of media with no video, "
        "or a concurrent change got there first"
    )
}


def project_not_found() -> ApiError:
    return ApiError(404, "not_found", "Project not found")


def export_not_found() -> ApiError:
    return ApiError(404, "not_found", "Export not found")


def download_name(title: str, extension: str) -> str:
    """`<project title> (edit).<ext>`: what the browser saves the file as."""
    return f"{title} (edit).{extension}"


@router.post(
    "/projects/{project_id}/exports",
    status_code=status.HTTP_201_CREATED,
    summary="Queue an export of a saved edit revision",
    description=(
        "Inserts a queued export and enqueues one `export` job with payload "
        '`{"export_id": ...}` (cutline_core.models.exports.ExportJobPayload), in one '
        "transaction. If an identical export (same revision, format, captions and aspect) is "
        "already queued, rendering or ready, that export is returned instead and nothing is "
        "queued; a failed one is not reused."
    ),
    responses={**OWNED, **_CREATE_CONFLICT},
)
async def create_export(user: CurrentUser, project_id: UUID, body: ExportCreate, pool: Pool) -> Export:
    async with pool.acquire() as conn, conn.transaction():
        if not await projects_q.lock_owned_project(conn, owner_id=user.id, project_id=project_id):
            raise project_not_found()
        if not await exports_q.lock_edit_revision(conn, project_id=project_id, revision=body.revision):
            raise ApiError(409, "no_such_revision", f"This project has no saved revision {body.revision}")
        media = await media_q.get_project_media(conn, project_id)
        if media is None or media.state != "ready":
            raise ApiError(409, "media_not_ready", "The media isn't ready to export yet")
        if body.format == "mp4" and media.has_video is not True:
            raise ApiError(409, "no_video", "This media has no video; export an m4a instead")
        existing = await exports_q.find_reusable(
            conn,
            project_id=project_id,
            revision=body.revision,
            fmt=body.format,
            captions=body.captions,
            aspect=body.aspect,
        )
        if existing is not None:
            return existing
        export_id = uuid.uuid4()
        job_id = await queue.enqueue(
            conn,
            kind=EXPORT_JOB_KIND,
            payload=ExportJobPayload(export_id=export_id).to_payload(),
            project_id=project_id,
            dedupe_key=export_job_dedupe_key(export_id),
        )
        export = await exports_q.insert_queued_export(
            conn,
            export_id=export_id,
            project_id=project_id,
            revision=body.revision,
            fmt=body.format,
            captions=body.captions,
            aspect=body.aspect,
            job_id=job_id,
        )
        await queue.publish_event(conn, user.id, ServerEvent(ExportEvent(type="export", export=export)))
    return export


@router.get(
    "/projects/{project_id}/exports",
    summary="The project's exports, newest first",
    description=f"At most the {exports_q.LIST_LIMIT} newest.",
    responses=OWNED,
)
async def list_exports(user: CurrentUser, project_id: UUID, pool: Pool) -> ExportList:
    async with pool.acquire() as conn:
        if not await projects_q.is_owner(conn, owner_id=user.id, project_id=project_id):
            raise project_not_found()
        items = await exports_q.list_project_exports(conn, project_id)
    return ExportList(items=items)


@router.get("/exports/{export_id}", summary="Export status", responses=OWNED)
async def get_export(user: CurrentUser, export_id: UUID, pool: Pool) -> Export:
    found = await exports_q.get_owned_export(pool, owner_id=user.id, export_id=export_id)
    if found is None:
        raise export_not_found()
    return found.export


@router.get(
    "/exports/{export_id}/download",
    summary="Presigned download URLs for a ready export",
    description=(
        'The media URL downloads as "<project title> (edit).mp4" (or .m4a); `captions_url` is the '
        "VTT or SRT sidecar when the export has one."
    ),
    responses={**OWNED, 409: _error("The export is not ready")},
)
async def download_export(
    user: CurrentUser, export_id: UUID, pool: Pool, storage: StorageDep, settings: AppSettings
) -> ExportDownload:
    found = await exports_q.get_owned_export(pool, owner_id=user.id, export_id=export_id)
    if found is None:
        raise export_not_found()
    export = found.export
    if export.state != "ready" or found.storage_key is None:
        raise ApiError(409, "export_not_ready", f"The export is {export.state}, not ready")
    # Presigning happens with no connection held (the lookup above released it).
    expires_s = settings.playback_url_expires_s
    expires_at = datetime.now(UTC) + timedelta(seconds=expires_s)
    media_url = await storage.presign_get(
        found.storage_key, expires_s=expires_s, download_filename=download_name(found.title, export.format)
    )
    captions_url = None
    if found.captions_key is not None and export.captions in ("vtt", "srt"):
        captions_url = await storage.presign_get(
            found.captions_key,
            expires_s=expires_s,
            download_filename=download_name(found.title, export.captions),
        )
    return ExportDownload(media_url=media_url, captions_url=captions_url, expires_at=expires_at)
