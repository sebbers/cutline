"""SQL for users, magic links and sessions. Owned by Track A (API core).

Tokens never reach the database: callers pass a SHA-256 hash (`hash_token`).
"""

from __future__ import annotations

import hashlib
from datetime import datetime
from uuid import UUID

import asyncpg
from asyncpg.pool import PoolConnectionProxy

from cutline_core.models.auth import User

# A connection (plain or from the pool), or the pool itself for single statements.
Conn = asyncpg.Connection | PoolConnectionProxy
Executor = Conn | asyncpg.Pool


def hash_token(token: str) -> bytes:
    return hashlib.sha256(token.encode()).digest()


def _user(row: asyncpg.Record) -> User:
    return User(id=row["id"], email=row["email"], created_at=row["created_at"])


async def create_magic_link_if_allowed(
    conn: Conn,
    *,
    email: str,
    token_hash: bytes,
    ttl_s: int,
    rate_limit: int,
    rate_window_s: int,
) -> bool:
    """Insert a magic link unless `email` already has `rate_limit` links in the window.

    Returns False (and inserts nothing) when rate limited. A transaction-scoped advisory
    lock on the address makes the count-then-insert exact under concurrent requests.
    """
    async with conn.transaction():
        await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended('magic_link:' || $1, 0))", email)
        recent = await conn.fetchval(
            """SELECT count(*) FROM magic_links
               WHERE email = $1 AND created_at > now() - make_interval(secs => $2)""",
            email,
            float(rate_window_s),
        )
        if recent >= rate_limit:
            return False
        await conn.execute(
            """INSERT INTO magic_links (email, token_hash, expires_at)
               VALUES ($1, $2, now() + make_interval(secs => $3))""",
            email,
            token_hash,
            float(ttl_s),
        )
    return True


async def consume_magic_link(conn: Conn, token_hash: bytes) -> str | None:
    """Mark an unused, unexpired link used and return its email, or None.

    A single conditional UPDATE: of two concurrent calls with the same token, the second
    waits on the row lock, then sees used_at set and matches nothing.
    """
    email: str | None = await conn.fetchval(
        """UPDATE magic_links SET used_at = now()
           WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
           RETURNING email""",
        token_hash,
    )
    return email


async def get_or_create_user(conn: Conn, email: str) -> User:
    row = await conn.fetchrow(
        """INSERT INTO users (email) VALUES ($1)
           ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
           RETURNING id, email, created_at""",
        email,
    )
    assert row is not None
    return _user(row)


async def create_session(conn: Conn, *, user_id: UUID, token_hash: bytes, ttl_s: int) -> datetime:
    """Insert a session and return its expiry."""
    expires_at: datetime = await conn.fetchval(
        """INSERT INTO sessions (user_id, token_hash, expires_at)
           VALUES ($1, $2, now() + make_interval(secs => $3))
           RETURNING expires_at""",
        user_id,
        token_hash,
        float(ttl_s),
    )
    return expires_at


async def user_for_session(conn: Executor, token_hash: bytes) -> User | None:
    row = await conn.fetchrow(
        """SELECT u.id, u.email, u.created_at
           FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()""",
        token_hash,
    )
    return _user(row) if row is not None else None


async def revoke_session(conn: Executor, token_hash: bytes) -> bool:
    status: str = await conn.execute(
        "UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL", token_hash
    )
    return status != "UPDATE 0"
