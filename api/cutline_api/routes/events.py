"""Job status and the server-sent-event stream. Owned by Track B (job queue)."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse

from cutline_api.deps import Pool
from cutline_api.errors import AUTHED, NOT_IMPLEMENTED, OWNED, ApiError
from cutline_api.events_hub import EventsHub, get_events_hub
from cutline_api.routes.auth import CurrentUser
from cutline_core import queue
from cutline_core.models import Job, ServerEvent


class EventStreamResponse(StreamingResponse):
    media_type = "text/event-stream"


Hub = Annotated[EventsHub, Depends(get_events_hub)]

# Sent first: tells EventSource to wait 3 s before reconnecting, and flushes headers.
STREAM_PREAMBLE = ": connected\nretry: 3000\n\n"
# Sent after 15 s without other messages, as a real event so clients can tell a
# quiet stream from a dead one.
PING = "event: ping\ndata: {}\n\n"

# 501 stays documented while current_user (Track A) is still a Phase 0 stub.
router = APIRouter(prefix="/v1", tags=["events"], responses=NOT_IMPLEMENTED)


@router.get("/jobs/{job_id}", summary="Job status (the polling fallback for SSE)", responses=OWNED)
async def get_job(user: CurrentUser, job_id: UUID, pool: Pool) -> Job:
    job = await queue.get_job_for_owner(pool, job_id, owner_id=user.id)
    if job is None:
        raise ApiError(404, "not_found", "Job not found")
    return job


@router.get(
    "/events",
    response_class=EventStreamResponse,
    summary="Live job, media and export updates for the signed-in user",
    description=(
        "A text/event-stream. Each message is `event: <type>` (job, media or export) and "
        "`data: <ServerEvent JSON>`. After 15 s without other messages the server sends "
        "`event: ping` with `data: {}`, so a stream silent for much longer is dead. The "
        "server ends streams on purpose: every 5 minutes, at shutdown, when a client reads "
        "too slowly, and after its own database listener reconnects. Events are not "
        "replayed, so whenever the stream (re)opens, poll GET /v1/jobs/{job_id} (and the "
        "media and export routes) to catch up."
    ),
    responses={
        **AUTHED,
        200: {"model": ServerEvent, "description": "One ServerEvent per SSE message"},
    },
)
async def events(user: CurrentUser, hub: Hub) -> EventStreamResponse:
    return EventStreamResponse(
        _stream(hub, user.id),
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


async def _stream(hub: EventsHub, user_id: UUID) -> AsyncIterator[str]:
    sub = hub.subscribe(user_id)
    loop = asyncio.get_running_loop()
    # Streams end by themselves now and then (EventSource reconnects), so no
    # response can hold up a server shutdown for long.
    ends_at = loop.time() + hub.max_stream_seconds
    try:
        yield STREAM_PREAMBLE
        while (left := ends_at - loop.time()) > 0:
            try:
                async with asyncio.timeout(min(hub.keepalive_seconds, left)):
                    message = await sub.get()
            except TimeoutError:
                if loop.time() < ends_at:
                    yield PING
                continue
            if message is None:  # shutdown, a hub reconnect, or dropped as too slow
                return
            yield message.encode()
    finally:
        hub.unsubscribe(sub)
