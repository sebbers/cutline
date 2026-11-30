"""The edit (cuts over word indices) with a revision check. Owned by Track A (API core).

Saves are append-only: base_revision N inserts revision N + 1. A stale base_revision,
or losing a race to another save of the same revision, is a 409 carrying the current
edit (C6). Cuts are checked by running them through the shared timeline function; out
of range spans are kept as sent, because the timeline clamps them (docs/timeline.md).
"""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from cutline_api.deps import DbErrorGuard, Pool
from cutline_api.errors import OWNED, ApiError, _error
from cutline_api.routes.auth import CurrentUser
from cutline_core.models import Edit, EditConflictResponse, EditSaveRequest, ErrorBody
from cutline_core.queries import edits as edits_q
from cutline_core.queries import media as media_q
from cutline_core.queries import projects as projects_q
from cutline_core.timeline import TimelineError, compute_timeline

router = APIRouter(
    prefix="/v1/projects/{project_id}/edit",
    tags=["edits"],
    dependencies=[DbErrorGuard],
)


def project_not_found() -> ApiError:
    return ApiError(404, "not_found", "Project not found")


class EditConflict(Exception):
    def __init__(self, current: Edit) -> None:
        self.current = current


def _conflict_response(current: Edit) -> JSONResponse:
    body = EditConflictResponse(
        error=ErrorBody(
            code="stale_revision",
            message=f"The edit is at revision {current.revision}; reload it and apply your change again",
        ),
        current=current,
    )
    return JSONResponse(status_code=409, content=body.model_dump(mode="json"))


@router.get("", summary="The current edit (revision 0 with no cuts if none saved)", responses=OWNED)
async def get_edit(user: CurrentUser, project_id: UUID, pool: Pool) -> Edit:
    async with pool.acquire() as conn:
        if not await projects_q.is_owner(conn, owner_id=user.id, project_id=project_id):
            raise project_not_found()
        return await edits_q.current_edit(conn, project_id)


@router.put(
    "",
    response_model=Edit,
    summary="Save a new revision of the edit",
    description=(
        "Succeeds only if base_revision is the current revision; otherwise 409 with the current edit (C6)."
    ),
    responses={
        **OWNED,
        400: _error("base_transcript_version does not exist, or the cuts do not fit the transcript"),
        409: {"model": EditConflictResponse, "description": "base_revision is stale"},
    },
)
async def save_edit(
    user: CurrentUser, project_id: UUID, body: EditSaveRequest, pool: Pool
) -> Edit | JSONResponse:
    async with pool.acquire() as conn:
        try:
            async with conn.transaction():
                if not await projects_q.is_owner(conn, owner_id=user.id, project_id=project_id):
                    raise project_not_found()
                current = await edits_q.current_edit(conn, project_id)
                if current.revision != body.base_revision:
                    raise EditConflict(current)
                timing = await media_q.transcript_timing(
                    conn, project_id=project_id, version=body.base_transcript_version
                )
                if timing is None or timing.duration_ms is None:
                    raise ApiError(
                        400,
                        "invalid_transcript_version",
                        f"This project has no transcript version {body.base_transcript_version}",
                    )
                try:
                    compute_timeline(timing.words, timing.duration_ms, [c.to_timeline() for c in body.cuts])
                except TimelineError as exc:
                    if exc.code != "invalid_cut":
                        raise  # bad stored words or duration: our bug, not the client's
                    raise ApiError(400, "invalid_cut", str(exc)) from exc
                saved = await edits_q.insert_revision(
                    conn,
                    project_id=project_id,
                    revision=body.base_revision + 1,
                    base_transcript_version=body.base_transcript_version,
                    transcript_id=timing.transcript_id,
                    cuts=body.cuts,
                )
                if saved is None:
                    # Another save of the same base revision committed first.
                    raise EditConflict(await edits_q.current_edit(conn, project_id))
        except EditConflict as conflict:
            return _conflict_response(conflict.current)
    return saved
