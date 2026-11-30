"""Share links that play only the edited version. Owned by Track I (export and share)."""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Path, status

from cutline_api.errors import NOT_FOUND, NOT_IMPLEMENTED, OWNED, not_implemented
from cutline_api.routes.auth import CurrentUser
from cutline_core.models import PublicShare, ShareLink, ShareLinkCreate, ShareLinkList

router = APIRouter(prefix="/v1", tags=["share"], responses=NOT_IMPLEMENTED)


@router.post(
    "/projects/{project_id}/share-links",
    status_code=status.HTTP_201_CREATED,
    summary="Create a share link for a saved edit revision",
    responses={**OWNED, 409: {"description": "The revision does not exist"}},
)
async def create_share_link(user: CurrentUser, project_id: UUID, body: ShareLinkCreate) -> ShareLink:
    del user, project_id, body
    not_implemented()


@router.get("/projects/{project_id}/share-links", summary="The project's share links", responses=OWNED)
async def list_share_links(user: CurrentUser, project_id: UUID) -> ShareLinkList:
    del user, project_id
    not_implemented()


@router.post(
    "/share-links/{share_link_id}/revoke",
    summary="Revoke a share link (idempotent)",
    responses=OWNED,
)
async def revoke_share_link(user: CurrentUser, share_link_id: UUID) -> ShareLink:
    del user, share_link_id
    not_implemented()


@router.get(
    "/public/share/{token}",
    summary="Public view of a share link (no session needed)",
    description="Unknown and revoked tokens both return 404 (C8).",
    responses=NOT_FOUND,
)
async def get_public_share(token: Annotated[str, Path(min_length=16, max_length=128)]) -> PublicShare:
    del token
    not_implemented()
