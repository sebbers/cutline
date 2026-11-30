"""Presigned multipart upload, media and transcript reads. Owned by Track A (API core).

The browser uploads straight to the bucket. The api only starts the upload, signs part
URLs and finishes it. The object key is always `media/{project_id}/{uuid}`, never derived
from the filename (C7). Declared size and type are checked here, the real size again on
completion, and the contents by the probe job (ffprobe).

No database transaction or pooled connection is held across an S3 call: a slow bucket
must not exhaust the pool. Init creates the multipart upload first, then records it in a
short transaction. Complete claims the row (see queries/media.py), calls S3 with no
transaction open, then finishes in one short transaction: uploaded, probe job, event.
"""

from __future__ import annotations

import logging
import math
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Response, status

from cutline_api.deps import AppSettings, DbErrorGuard, Pool, StorageDep, track_a_startup
from cutline_api.errors import OWNED, ApiError, _error
from cutline_api.routes.auth import CurrentUser
from cutline_core import queue
from cutline_core.models import (
    Media,
    MediaEvent,
    PartUrl,
    PartUrlsRequest,
    PartUrlsResponse,
    ServerEvent,
    Transcript,
    UploadCompleteRequest,
    UploadCompleteResponse,
    UploadInitRequest,
    UploadInitResponse,
)
from cutline_core.queries import edits as edits_q
from cutline_core.queries import media as media_q
from cutline_core.queries import projects as projects_q
from cutline_core.queries.media import MediaRow
from cutline_core.settings import Settings
from cutline_core.storage import CompletedPart, ObjectInfo, Storage

log = logging.getLogger("cutline.api.media")

router = APIRouter(
    prefix="/v1",
    tags=["media"],
    dependencies=[DbErrorGuard],
    lifespan=track_a_startup,
)

_CONFLICT: dict[int | str, dict[str, Any]] = {
    409: _error("The project already has media, or the upload is not in progress")
}
# Media past this point has a complete object in the bucket.
_PLAYABLE = {"uploaded", "probing", "transcribing", "ready"}
# An existing media row in one of these states may be replaced by a new upload or
# aborted ("completing" only once its claim has gone stale).
_REPLACEABLE = {"uploading", "completing", "failed"}


def media_not_found() -> ApiError:
    return ApiError(404, "not_found", "Media not found")


def media_has_edits() -> ApiError:
    return ApiError(409, "media_has_edits", "This project has saved edits; create a new project instead")


def storage_key_for(project_id: UUID) -> str:
    """The only way an object key is made (C7)."""
    return f"media/{project_id}/{uuid.uuid4()}"


def part_count(size_bytes: int, part_size_bytes: int) -> int:
    return max(1, math.ceil(size_bytes / part_size_bytes))


def row_part_count(row: MediaRow, settings: Settings) -> int:
    """The part count from the part size stored at init (rows before 0002: the setting)."""
    return part_count(row.size_bytes, row.part_size_bytes or settings.upload_part_size_bytes)


def upload_deadline(row: MediaRow, settings: Settings) -> datetime:
    return row.created_at + timedelta(seconds=settings.upload_expires_s)


async def to_api_media(row: MediaRow, storage: Storage, settings: Settings, *, urls: bool = True) -> Media:
    """The public model. `urls=False` leaves out presigned URLs (for events: small, no secrets)."""
    playback_url = peaks_url = None
    if urls and row.state in _PLAYABLE:
        playback_url = await storage.presign_get(row.storage_key, expires_s=settings.playback_url_expires_s)
    if urls and row.peaks_key:
        peaks_url = await storage.presign_get(row.peaks_key, expires_s=settings.playback_url_expires_s)
    return Media(
        id=row.id,
        project_id=row.project_id,
        state=row.state,
        original_filename=row.original_filename,
        mime=row.mime,
        size_bytes=row.size_bytes,
        duration_ms=row.duration_ms,
        sample_rate=row.sample_rate,
        has_video=row.has_video,
        width=row.width,
        height=row.height,
        playback_url=playback_url,
        peaks_url=peaks_url,
        error=row.error,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


async def _discard(storage: Storage, row: MediaRow) -> None:
    """Best-effort removal of a replaced media's upload, object and peaks.

    Each step is tried on its own, so a failed abort still lets the deletes run.
    """
    if row.upload_id:
        try:
            await storage.abort_multipart_upload(row.storage_key, upload_id=row.upload_id)
        except Exception:
            log.exception("could not abort the upload of replaced media %s", row.id)
    for key in (row.storage_key, row.peaks_key):
        if key:
            try:
                await storage.delete(key)
            except Exception:
                log.exception("could not delete %s of replaced media %s", key, row.id)


def _check_replaceable(existing: MediaRow, settings: Settings) -> None:
    if existing.state not in _REPLACEABLE:
        raise ApiError(409, "media_exists", "This project already has media")
    if existing.claimed_within(settings.upload_complete_claim_ttl_s):
        raise ApiError(409, "upload_completing", "The current upload is being completed")


@router.post(
    "/projects/{project_id}/media",
    status_code=status.HTTP_201_CREATED,
    summary="Start a presigned multipart upload",
    description=(
        "The server generates the object key (C7). Size and duration are re-checked by ffprobe. "
        "Media that is still uploading or has failed is replaced; any other media is a 409."
    ),
    responses={
        **OWNED,
        **_CONFLICT,
        413: _error("Larger than the upload limit"),
        415: _error("Not an accepted media type"),
    },
)
async def init_upload(
    user: CurrentUser,
    project_id: UUID,
    body: UploadInitRequest,
    pool: Pool,
    storage: StorageDep,
    settings: AppSettings,
) -> UploadInitResponse:
    if body.mime not in settings.allowed_upload_mimes:
        raise ApiError(415, "unsupported_media_type", f"{body.mime} is not accepted")
    if body.size_bytes > settings.max_upload_bytes:
        raise ApiError(413, "too_large", f"Uploads are limited to {settings.max_upload_bytes} bytes")
    part_size = settings.upload_part_size_bytes
    count = part_count(body.size_bytes, part_size)
    if count > 10000:
        raise ApiError(413, "too_large", "Too many upload parts for this size")

    # Fast checks without locks, so a request that will be refused never touches S3.
    if not await projects_q.is_owner(pool, owner_id=user.id, project_id=project_id):
        raise ApiError(404, "not_found", "Project not found")
    current = await media_q.get_project_media(pool, project_id)
    if current is not None:
        _check_replaceable(current, settings)

    media_id = uuid.uuid4()
    key = storage_key_for(project_id)
    upload_id = await storage.create_multipart_upload(key, content_type=body.mime)  # no transaction open
    replaced: MediaRow | None = None
    row: MediaRow | None = None
    try:
        async with pool.acquire() as conn, conn.transaction():
            # Project first, then media: the same lock order as deleting the project.
            if not await projects_q.lock_owned_project(conn, owner_id=user.id, project_id=project_id):
                raise ApiError(404, "not_found", "Project not found")
            existing = await media_q.lock_project_media(conn, project_id)
            if existing is not None:
                _check_replaceable(existing, settings)
                # Edits name a transcript version, not a media file, so after a replacement
                # they would point at a different recording. Refuse instead.
                if await edits_q.has_revisions(conn, project_id):
                    raise media_has_edits()
                await media_q.delete_media(conn, existing.id)
                replaced = existing
            row = await media_q.insert_uploading_media(
                conn,
                media_id=media_id,
                project_id=project_id,
                storage_key=key,
                upload_id=upload_id,
                original_filename=body.filename,
                mime=body.mime,
                size_bytes=body.size_bytes,
                part_size_bytes=part_size,
            )
            if row is None:  # a concurrent init won the unique (project_id)
                raise ApiError(409, "media_exists", "This project already has media")
    finally:
        if row is None:  # nothing committed: drop the multipart upload we started
            try:
                await storage.abort_multipart_upload(key, upload_id=upload_id)
            except Exception:
                log.exception("could not abort unused upload %s", upload_id)
    if replaced is not None:
        await _discard(storage, replaced)
    return UploadInitResponse(
        media_id=row.id,
        upload_id=upload_id,
        part_size_bytes=part_size,
        part_count=count,
        expires_at=upload_deadline(row, settings),
    )


def _check_uploading(row: MediaRow, settings: Settings, *, completing_ok: bool = False) -> None:
    states = ("uploading", "completing") if completing_ok else ("uploading",)
    if row.state not in states or row.upload_id is None:
        raise ApiError(409, "not_uploading", f"The upload is not in progress (media is {row.state})")
    if row.db_now > upload_deadline(row, settings):
        raise ApiError(409, "upload_expired", "The upload took too long; start a new one")


@router.post(
    "/media/{media_id}/upload/parts",
    summary="Presigned PUT URLs for upload parts",
    responses={**OWNED, **_CONFLICT, 400: _error("A part number is beyond the upload's part count")},
)
async def upload_part_urls(
    user: CurrentUser,
    media_id: UUID,
    body: PartUrlsRequest,
    pool: Pool,
    storage: StorageDep,
    settings: AppSettings,
) -> PartUrlsResponse:
    row = await media_q.get_owned_media(pool, owner_id=user.id, media_id=media_id)
    if row is None:
        raise media_not_found()
    _check_uploading(row, settings)
    assert row.upload_id is not None
    count = row_part_count(row, settings)
    bad = [n for n in body.part_numbers if n > count]
    if bad:
        raise ApiError(400, "invalid_part", f"Part {bad[0]} is beyond this upload's {count} parts")
    expires_s = settings.upload_url_expires_s
    parts = [
        PartUrl(
            part_number=n,
            url=await storage.presign_upload_part(
                row.storage_key, upload_id=row.upload_id, part_number=n, expires_s=expires_s
            ),
        )
        for n in sorted(set(body.part_numbers))
    ]
    return PartUrlsResponse(parts=parts, expires_at=datetime.now(UTC) + timedelta(seconds=expires_s))


@router.post(
    "/media/{media_id}/upload/complete",
    summary="Finish the multipart upload and queue the probe job",
    description=(
        "Checks the stored object's real size. On any failure the object is deleted and the "
        "media is marked failed; start a new upload to retry."
    ),
    responses={
        **OWNED,
        **_CONFLICT,
        400: _error("The parts do not make a complete upload"),
        413: _error("The stored object is larger than the upload limit"),
    },
)
async def complete_upload(
    user: CurrentUser,
    media_id: UUID,
    body: UploadCompleteRequest,
    pool: Pool,
    storage: StorageDep,
    settings: AppSettings,
) -> UploadCompleteResponse:
    numbers = [p.part_number for p in body.parts]
    if len(set(numbers)) != len(numbers):
        # A client bug, not a failed upload: nothing changes, the client can fix and retry.
        raise ApiError(400, "invalid_parts", "A part number is listed twice")
    parts = [CompletedPart(part_number=p.part_number, etag=p.etag) for p in body.parts]

    # 1. Claim (one autocommitted statement).
    current = await media_q.get_owned_media(pool, owner_id=user.id, media_id=media_id)
    if current is None:
        raise media_not_found()
    # A stale 'completing' claim may be taken over; claim_completion decides.
    _check_uploading(current, settings, completing_ok=True)
    token = uuid.uuid4().hex
    row = await media_q.claim_completion(
        pool, owner_id=user.id, media_id=media_id, token=token, ttl_s=settings.upload_complete_claim_ttl_s
    )
    if row is None:
        if current.claimed_within(settings.upload_complete_claim_ttl_s):
            raise ApiError(409, "upload_completing", "The upload is being completed")
        raise ApiError(409, "not_uploading", "The upload is not in progress, or is being completed")
    assert row.upload_id is not None

    # 2. S3, with no transaction or connection held.
    try:
        info, failure = await _finish_in_storage(storage, row, parts, settings)
    except BaseException:
        await media_q.release_claim(pool, media_id=media_id, token=token)  # S3 is down: retry later
        raise
    if failure is not None:
        if await media_q.mark_upload_failed(pool, media_id=media_id, error=failure.message, token=token):
            await _abandon(storage, row)  # after the commit; only if we still held the claim
        raise failure
    assert info is not None

    # 3. One short transaction: uploaded, probe job, event.
    try:
        async with pool.acquire() as conn, conn.transaction():
            if not await projects_q.lock_owned_project(conn, owner_id=user.id, project_id=row.project_id):
                raise _ProjectGone
            uploaded = await media_q.mark_uploaded(
                conn, media_id=media_id, size_bytes=info.size_bytes, token=token
            )
            if uploaded is None:
                raise _ClaimLost
            job_id = await queue.enqueue(
                conn,
                kind="probe",
                payload={"media_id": str(media_id)},
                project_id=uploaded.project_id,
                dedupe_key=f"probe:{media_id}",
            )
            event_media = await to_api_media(uploaded, storage, settings, urls=False)
            await queue.publish_event(conn, user.id, ServerEvent(MediaEvent(type="media", media=event_media)))
    except _ClaimLost:
        # While we were in S3 the row was aborted or replaced (our object is now nobody's),
        # or another request took over the same upload (the object is its result too).
        now = await media_q.get_owned_media(pool, owner_id=user.id, media_id=media_id)
        if now is None or now.storage_key != row.storage_key:
            try:
                await storage.delete(row.storage_key)
            except Exception:
                log.exception("could not delete orphaned %s", row.storage_key)
            raise media_not_found() from None
        raise ApiError(409, "upload_completing", "Another request took over this upload") from None
    except _ProjectGone:
        # Deleted while we were in S3. Its cleanup ran before the object existed.
        try:
            await storage.delete(row.storage_key)
        except Exception:
            log.exception("could not delete orphaned %s", row.storage_key)
        raise media_not_found() from None
    except BaseException:
        # Rolled back: the object is complete in the bucket, the row still says uploading.
        # Give the claim back so a retry finds the object (see _finish_in_storage).
        try:
            await media_q.release_claim(pool, media_id=media_id, token=token)
        except Exception:
            log.exception("could not release the completion claim on %s", media_id)
        raise
    return UploadCompleteResponse(media=await to_api_media(uploaded, storage, settings), job_id=job_id)


class _ProjectGone(Exception):
    pass


class _ClaimLost(Exception):
    pass


async def _finish_in_storage(
    storage: Storage, row: MediaRow, parts: list[CompletedPart], settings: Settings
) -> tuple[ObjectInfo | None, ApiError | None]:
    """Complete the multipart upload and check the object. Returns (info, failure)."""
    assert row.upload_id is not None
    try:
        await storage.complete_multipart_upload(row.storage_key, upload_id=row.upload_id, parts=parts)
    except Exception:
        # Maybe an earlier attempt completed it and failed afterwards (the upload id is then
        # gone). If the object is there, that attempt's work stands.
        info = await storage.head(row.storage_key)
        if info is None:
            log.warning("completing upload for media %s failed", row.id, exc_info=True)
            return None, ApiError(400, "upload_incomplete", "The storage rejected the uploaded parts")
        log.info("upload for media %s was already complete", row.id)
    else:
        info = await storage.head(row.storage_key)
        if info is None:
            return None, ApiError(400, "upload_incomplete", "The uploaded object is missing")
    if info.size_bytes > settings.max_upload_bytes:
        return info, ApiError(413, "too_large", f"Uploads are limited to {settings.max_upload_bytes} bytes")
    return info, None


async def _abandon(storage: Storage, row: MediaRow) -> None:
    """Remove whatever a failed completion left behind: the object, or the open upload."""
    assert row.upload_id is not None
    try:
        await storage.abort_multipart_upload(row.storage_key, upload_id=row.upload_id)
    except Exception:
        log.debug("abort after failed completion", exc_info=True)
    try:
        await storage.delete(row.storage_key)
    except Exception:
        log.exception("could not delete %s after a failed upload", row.storage_key)


def _check_abortable(row: MediaRow, settings: Settings) -> None:
    if row.state not in _REPLACEABLE:
        raise ApiError(409, "upload_finished", f"The upload has finished (media is {row.state})")
    if row.claimed_within(settings.upload_complete_claim_ttl_s):
        raise ApiError(409, "upload_completing", "The upload is being completed")


@router.delete(
    "/media/{media_id}/upload",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="Abort an upload and remove its media",
    description=(
        "For media that is uploading, has failed, or whose completion claim has gone stale: "
        "aborts the multipart upload, deletes the stored object and the media row, so the "
        "project can start a new upload with POST /v1/projects/{project_id}/media. Media that "
        "is completing, uploaded, probing, transcribing or ready is a 409."
    ),
    responses={**OWNED, **_CONFLICT},
)
async def abort_upload(
    user: CurrentUser, media_id: UUID, pool: Pool, storage: StorageDep, settings: AppSettings
) -> Response:
    current = await media_q.get_owned_media(pool, owner_id=user.id, media_id=media_id)
    if current is None:
        raise media_not_found()
    _check_abortable(current, settings)  # refuse early, without locks
    async with pool.acquire() as conn, conn.transaction():
        # Project, then media: the same lock order as init, complete and project delete.
        if not await projects_q.lock_owned_project(conn, owner_id=user.id, project_id=current.project_id):
            raise media_not_found()
        row = await media_q.lock_project_media(conn, current.project_id)
        if row is None or row.id != media_id:
            raise media_not_found()
        _check_abortable(row, settings)
        if await edits_q.has_revisions(conn, row.project_id):
            raise media_has_edits()
        await media_q.delete_media(conn, media_id)
    # After the commit, with no connection held: the bucket's lifecycle rule aborts any
    # multipart upload this best-effort cleanup misses.
    await _discard(storage, row)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/media/{media_id}", summary="Get media and its processing state", responses=OWNED)
async def get_media(
    user: CurrentUser, media_id: UUID, pool: Pool, storage: StorageDep, settings: AppSettings
) -> Media:
    row = await media_q.get_owned_media(pool, owner_id=user.id, media_id=media_id)
    if row is None:
        raise media_not_found()
    return await to_api_media(row, storage, settings)


@router.get(
    "/media/{media_id}/transcript",
    summary="The latest transcript with word timings",
    description="404 with code no_transcript until transcription has finished.",
    responses=OWNED,
)
async def get_transcript(user: CurrentUser, media_id: UUID, pool: Pool) -> Transcript:
    async with pool.acquire() as conn:
        row = await media_q.get_owned_media(conn, owner_id=user.id, media_id=media_id)
        if row is None:
            raise media_not_found()
        transcript = await media_q.latest_transcript(conn, media_id)
    if transcript is None:
        raise ApiError(404, "no_transcript", "This media has no transcript yet")
    return transcript
