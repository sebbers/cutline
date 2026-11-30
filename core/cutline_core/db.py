"""asyncpg pool helper. Queries live in cutline_core.queries, never in route handlers."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import asyncpg
from asyncpg.pool import PoolConnectionProxy

from cutline_core.settings import Settings, get_settings

Pool = asyncpg.Pool
Connection = asyncpg.Connection
# What every query and queue function takes: a plain connection or one acquired from a
# pool (asyncpg hands out a PoolConnectionProxy). No casts needed at call sites.
Conn = asyncpg.Connection | PoolConnectionProxy
# A connection, or the pool itself for single autocommitted statements.
Executor = Conn | asyncpg.Pool


async def create_pool(settings: Settings | None = None, *, dsn: str | None = None) -> asyncpg.Pool:
    s = settings or get_settings()
    pool = await asyncpg.create_pool(
        dsn=dsn or s.database_url,
        min_size=s.db_pool_min_size,
        max_size=s.db_pool_max_size,
        command_timeout=30,
    )
    assert pool is not None
    return pool


@asynccontextmanager
async def pool_context(
    settings: Settings | None = None, *, dsn: str | None = None
) -> AsyncIterator[asyncpg.Pool]:
    pool = await create_pool(settings, dsn=dsn)
    try:
        yield pool
    finally:
        await pool.close()


async def ping(pool: asyncpg.Pool) -> bool:
    """True if the database answers a trivial query."""
    from cutline_core.queries import health

    return await health.ping(pool)
