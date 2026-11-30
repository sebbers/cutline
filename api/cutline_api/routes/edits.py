"""The edit (cuts over word indices) with a revision check. Owned by Track A (API core)."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter

from cutline_api.errors import NOT_IMPLEMENTED, OWNED, not_implemented
from cutline_api.routes.auth import CurrentUser
from cutline_core.models import Edit, EditConflictResponse, EditSaveRequest

router = APIRouter(prefix="/v1/projects/{project_id}/edit", tags=["edits"], responses=NOT_IMPLEMENTED)


@router.get("", summary="The current edit (revision 0 with no cuts if none saved)", responses=OWNED)
async def get_edit(user: CurrentUser, project_id: UUID) -> Edit:
    del user, project_id
    not_implemented()


@router.put(
    "",
    summary="Save a new revision of the edit",
    description=(
        "Succeeds only if base_revision is the current revision; otherwise 409 with the current edit (C6)."
    ),
    responses={
        **OWNED,
        409: {"model": EditConflictResponse, "description": "base_revision is stale"},
    },
)
async def save_edit(user: CurrentUser, project_id: UUID, body: EditSaveRequest) -> Edit:
    del user, project_id, body
    not_implemented()
