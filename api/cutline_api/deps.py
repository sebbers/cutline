"""FastAPI dependencies shared by all routers."""

from __future__ import annotations

from typing import Annotated, cast

import asyncpg
from fastapi import Depends, Request


def get_pool(request: Request) -> asyncpg.Pool:
    """The asyncpg pool created in the app lifespan."""
    return cast(asyncpg.Pool, request.app.state.pool)


Pool = Annotated[asyncpg.Pool, Depends(get_pool)]
