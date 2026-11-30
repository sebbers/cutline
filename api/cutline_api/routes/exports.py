"""Exports of an edit revision. Owned by Track I (export and share)."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, status

from cutline_api.errors import NOT_IMPLEMENTED, OWNED, not_implemented
from cutline_api.routes.auth import CurrentUser
from cutline_core.models import Export, ExportCreate, ExportDownload

router = APIRouter(prefix="/v1", tags=["exports"], responses=NOT_IMPLEMENTED)


@router.post(
    "/projects/{project_id}/exports",
    status_code=status.HTTP_201_CREATED,
    summary="Queue an export of a saved edit revision",
    responses={**OWNED, 409: {"description": "Media not ready, or the revision does not exist"}},
)
async def create_export(user: CurrentUser, project_id: UUID, body: ExportCreate) -> Export:
    del user, project_id, body
    not_implemented()


@router.get("/exports/{export_id}", summary="Export status", responses=OWNED)
async def get_export(user: CurrentUser, export_id: UUID) -> Export:
    del user, export_id
    not_implemented()


@router.get(
    "/exports/{export_id}/download",
    summary="Presigned download URLs for a ready export",
    responses={**OWNED, 409: {"description": "The export is not ready"}},
)
async def download_export(user: CurrentUser, export_id: UUID) -> ExportDownload:
    del user, export_id
    not_implemented()
