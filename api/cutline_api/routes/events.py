"""Job status and the server-sent-event stream. Owned by Track B (job queue)."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter
from fastapi.responses import StreamingResponse

from cutline_api.errors import AUTHED, NOT_IMPLEMENTED, OWNED, not_implemented
from cutline_api.routes.auth import CurrentUser
from cutline_core.models import Job, ServerEvent


class EventStreamResponse(StreamingResponse):
    media_type = "text/event-stream"


router = APIRouter(prefix="/v1", tags=["events"], responses=NOT_IMPLEMENTED)


@router.get("/jobs/{job_id}", summary="Job status (the polling fallback for SSE)", responses=OWNED)
async def get_job(user: CurrentUser, job_id: UUID) -> Job:
    del user, job_id
    not_implemented()


@router.get(
    "/events",
    response_class=EventStreamResponse,
    summary="Live job, media and export updates for the signed-in user",
    description=(
        "A text/event-stream. Each message is `event: <type>` (job, media or export) and "
        "`data: <ServerEvent JSON>`. Send Last-Event-ID to resume; the browser polls "
        "GET /v1/jobs/{job_id} as a fallback."
    ),
    responses={
        **AUTHED,
        200: {"model": ServerEvent, "description": "One ServerEvent per SSE message"},
    },
)
async def events(user: CurrentUser) -> EventStreamResponse:
    del user
    not_implemented()
