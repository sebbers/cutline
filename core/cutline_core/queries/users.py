"""SQL for users, magic links and sessions. Owned by Track A (API core).

Tokens never reach the database: callers pass a SHA-256 hash (`hash_token`).
"""

from __future__ import annotations

import hashlib
from datetime import datetime
from typing import Literal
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


LinkOutcome = Literal["created", "email_limited", "global_limited"]


async def create_magic_link_if_allowed(
    conn: Conn,
    *,
    email: str,
    token_hash: bytes,
    ttl_s: int,
    rate_limit: int,
    rate_window_s: int,
    global_limit: int,
    purge: bool = False,
) -> LinkOutcome:
    """Insert a magic link unless the address or the whole system is over its limit.

    A transaction-scoped advisory lock on the address makes the per-address
    count-then-insert exact under concurrent requests. The global count is a soft cap
    (different addresses don't serialize). `purge` also deletes a batch of used or expired
    links that are older than the rate window, so the table stays small.
    """
    async with conn.transaction():
        if purge:
            await conn.execute(
                """DELETE FROM magic_links WHERE id IN (
                       SELECT id FROM magic_links
                       WHERE (used_at IS NOT NULL OR expires_at < now())
                         AND created_at < now() - make_interval(secs => $1)
                       LIMIT 500)""",
                float(rate_window_s),
            )
        await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended('magic_link:' || $1, 0))", email)
        counts = await conn.fetchrow(
            """SELECT count(*) FILTER (WHERE email = $1) AS mine, count(*) AS everyone FROM magic_links
               WHERE created_at > now() - make_interval(secs => $2)""",
            email,
            float(rate_window_s),
        )
        assert counts is not None
        if counts["mine"] >= rate_limit:
            return "email_limited"
        if counts["everyone"] >= global_limit:
            return "global_limited"
        await conn.execute(
            """INSERT INTO magic_links (email, token_hash, expires_at)
               VALUES ($1, $2, now() + make_interval(secs => $3))""",
            email,
            token_hash,
            float(ttl_s),
        )
    return "created"


async def consume_magic_link(conn: Conn, token_hash: bytes) -> str | None:
    """Mark an unused, unexpired link used and return its email, or None.

    A single conditional UPDATE: of two concurrent calls with the same token, the second
    waits on the row lock, then sees used_at set and matches nothing. On success every
    other outstanding link for the address is used up too; call it inside the transaction
    that creates the session.
    """
    email: str | None = await conn.fetchval(
        """UPDATE magic_links SET used_at = now()
           WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
           RETURNING email""",
        token_hash,
    )
    if email is not None:
        await conn.execute(
            "UPDATE magic_links SET used_at = now() WHERE email = $1 AND used_at IS NULL", email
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
