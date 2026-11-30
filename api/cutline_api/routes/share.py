"""Share links that play only a rendered export. Owned by Track I (export and share).

A link points at one ready export of its project, never at the source (see
cutline_core.models.share for the privacy rule and docs/export-and-share.md).

The public view is built from the export's file and edit.vtt, and the kept words:
`edited_words` decides which words survive by the word cuts' indices, so the text of a
cut word never reaches the response. Unknown and revoked tokens run the same single
query and get the same 404. The public route is rate-limited per client IP, in process
(like the sign-in limit): a soft limit per api instance.
"""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Path, Response, status
from fastapi.responses import JSONResponse

from cutline_api.deps import AppSettings, ClientIp, DbErrorGuard, IpLimiter, Pool, StorageDep
from cutline_api.errors import NOT_FOUND, OWNED, ApiError, _error, error_json
from cutline_api.routes.auth import CurrentUser
from cutline_core.captions import edited_words
from cutline_core.models import (
    PublicMedia,
    PublicShare,
    PublicWord,
    ShareLink,
    ShareLinkCreate,
    ShareLinkList,
)
from cutline_core.queries import exports as exports_q
from cutline_core.queries import projects as projects_q
from cutline_core.queries import share as share_q
from cutline_core.queries import transcripts as transcripts_q
from cutline_core.queries.share import PublicShareRow, ShareLinkRow
from cutline_core.settings import Settings
from cutline_core.storage_keys import EXPORT_MEDIA_CONTENT_TYPE
from cutline_core.timeline import Word, compute_timeline

router = APIRouter(prefix="/v1", tags=["share"], dependencies=[DbErrorGuard])

# Public page requests per client IP per window. A page load is one request, plus one
# refetch before the URLs expire, so this only stops scraping and token guessing.
PUBLIC_SHARE_RATE_LIMIT = 60
PUBLIC_SHARE_RATE_WINDOW_S = 60.0
# 24 random bytes: a 32-character URL-safe token.
TOKEN_BYTES = 24
SHARE_PATH = "/s/"


def new_token() -> str:
    return secrets.token_urlsafe(TOKEN_BYTES)


def share_url(settings: Settings, token: str) -> str:
    return f"{settings.public_base_url.rstrip('/')}{SHARE_PATH}{token}"


def to_share_link(row: ShareLinkRow, settings: Settings) -> ShareLink:
    return ShareLink(
        id=row.id,
        project_id=row.project_id,
        export_id=row.export_id,
        revision=row.revision,
        token=row.token,
        url=share_url(settings, row.token),
        created_at=row.created_at,
        revoked_at=row.revoked_at,
    )


def share_not_found() -> ApiError:
    return ApiError(404, "not_found", "Share link not found")


@router.post(
    "/projects/{project_id}/share-links",
    status_code=status.HTTP_201_CREATED,
    summary="Create a share link that plays one ready export",
    description=(
        "The export must belong to this project and be ready; otherwise 409. The link's "
        "revision is the export's."
    ),
    responses={**OWNED, 409: _error("The export is not in this project, or is not ready")},
)
async def create_share_link(
    user: CurrentUser, project_id: UUID, body: ShareLinkCreate, pool: Pool, settings: AppSettings
) -> ShareLink:
    async with pool.acquire() as conn, conn.transaction():
        if not await projects_q.lock_owned_project(conn, owner_id=user.id, project_id=project_id):
            raise ApiError(404, "not_found", "Project not found")
        export = await exports_q.get_project_export(conn, project_id=project_id, export_id=body.export_id)
        if export is None:
            raise ApiError(409, "export_not_in_project", "That export is not one of this project's")
        if export.state != "ready":
            raise ApiError(409, "export_not_ready", f"The export is {export.state}; share it once it's ready")
        row = await share_q.insert_share_link(
            conn, project_id=project_id, export_id=export.id, revision=export.revision, token=new_token()
        )
    return to_share_link(row, settings)


@router.get(
    "/projects/{project_id}/share-links",
    summary="The project's share links, newest first (revoked ones included)",
    responses=OWNED,
)
async def list_share_links(
    user: CurrentUser, project_id: UUID, pool: Pool, settings: AppSettings
) -> ShareLinkList:
    async with pool.acquire() as conn:
        if not await projects_q.is_owner(conn, owner_id=user.id, project_id=project_id):
            raise ApiError(404, "not_found", "Project not found")
        rows = await share_q.list_share_links(conn, project_id)
    return ShareLinkList(items=[to_share_link(r, settings) for r in rows])


@router.post(
    "/share-links/{share_link_id}/revoke",
    summary="Revoke a share link (idempotent)",
    responses=OWNED,
)
async def revoke_share_link(
    user: CurrentUser, share_link_id: UUID, pool: Pool, settings: AppSettings
) -> ShareLink:
    row = await share_q.revoke_owned(pool, owner_id=user.id, share_link_id=share_link_id)
    if row is None:
        raise share_not_found()
    return to_share_link(row, settings)


@router.get(
    "/public/share/{token}",
    summary="Public view of a share link (no session needed)",
    description=(
        "Unauthenticated. Returns only the rendered export, its WebVTT and the kept words in "
        "edited time; never the source media or a cut word. Unknown and revoked tokens both "
        "return 404 (C8). Rate-limited per client IP (429)."
    ),
    response_model=PublicShare,
    responses={**NOT_FOUND, 429: _error("Too many requests from this IP")},
)
async def get_public_share(
    token: Annotated[str, Path(min_length=16, max_length=128)],
    response: Response,
    pool: Pool,
    storage: StorageDep,
    settings: AppSettings,
    ip: ClientIp,
    limiter: IpLimiter,
) -> PublicShare | JSONResponse:
    if not limiter.allow(f"share:{ip}", limit=PUBLIC_SHARE_RATE_LIMIT, window_s=PUBLIC_SHARE_RATE_WINDOW_S):
        return _public_error(429, "rate_limited", "Too many requests; try again in a minute")
    async with pool.acquire() as conn:
        row = await share_q.get_public_share(conn, token)
        if row is None:
            return _public_error(404, "not_found", "Share link not found")
        source_words = await transcripts_q.get_words(conn, row.transcript_id) if row.transcript_id else []
    # No connection held from here: CPU work and presigning only.
    words = kept_words(row, source_words)
    expires_s = settings.playback_url_expires_s
    expires_at = datetime.now(UTC) + timedelta(seconds=expires_s)
    playback_url = await storage.presign_get(row.storage_key, expires_s=expires_s)
    captions_url = await storage.presign_get(row.vtt_key, expires_s=expires_s) if words else None
    response.headers.update(PUBLIC_HEADERS)
    return PublicShare(
        title=row.title,
        revision=row.revision,
        language=row.language,
        media=PublicMedia(
            playback_url=playback_url,
            mime=EXPORT_MEDIA_CONTENT_TYPE[row.format],
            duration_ms=row.duration_ms,
            has_video=row.format == "mp4",
            width=row.width,
            height=row.height,
        ),
        captions_url=captions_url,
        words=words,
        expires_at=expires_at,
    )


# On every public answer, success or not: never cache a presigned URL or an answer about a
# token, and never leak the page's URL (the token) to the hosts it loads from.
PUBLIC_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}


def _public_error(status_code: int, code: str, message: str) -> JSONResponse:
    response = error_json(status_code, code, message)
    response.headers.update(PUBLIC_HEADERS)
    return response


def kept_words(row: PublicShareRow, source_words: list[transcripts_q.WordRow]) -> list[PublicWord]:
    """The words the export contains, in edited time, without indices.

    `edited_words` drops every word inside a word cut by index, so a cut word's text is
    never included, even one with no audio. With no pinned transcript or no source
    duration there is nothing safe to show, so the list is empty.
    """
    if not source_words or row.source_duration_ms is None:
        return []
    cuts = [c.to_timeline() for c in row.cuts]
    timeline = compute_timeline(
        [Word(index=w.index, start_ms=w.start_ms, end_ms=w.end_ms) for w in source_words],
        row.source_duration_ms,
        cuts,
    )
    return [
        PublicWord(text=w.text, start_ms=w.start_ms, end_ms=w.end_ms)
        for w in edited_words(source_words, timeline, cuts)
    ]
