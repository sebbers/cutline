"""Liveness plus a database check."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Response

from cutline_api.deps import Pool
from cutline_core.models import Health
from cutline_core.queries import health as health_queries

router = APIRouter(tags=["health"])

DB_CHECK_TIMEOUT_S = 2.0


@router.get(
    "/healthz",
    summary="200 if the api and its database answer, else 503",
    responses={503: {"model": Health, "description": "The database did not answer"}},
)
async def healthz(pool: Pool, response: Response) -> Health:
    try:
        ok = await asyncio.wait_for(health_queries.ping(pool), timeout=DB_CHECK_TIMEOUT_S)
    except Exception:  # any failure to answer is "unavailable"
        ok = False
    if ok:
        return Health(status="ok", database="ok")
    response.status_code = 503
    return Health(status="degraded", database="unavailable")
