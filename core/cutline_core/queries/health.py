from __future__ import annotations

import asyncpg


async def ping(pool: asyncpg.Pool) -> bool:
    value = await pool.fetchval("SELECT 1")
    return bool(value == 1)
