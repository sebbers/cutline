"""FastAPI dependencies shared by all routers."""

from __future__ import annotations

import asyncio
import time
from collections import deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, cast

import asyncpg
from fastapi import Depends, FastAPI, Request
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from cutline_api.errors import ApiError, error_json
from cutline_core.email import EmailSender, check_email_config, sender_for
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import Storage


def get_pool(request: Request) -> asyncpg.Pool:
    """The asyncpg pool created in the app lifespan."""
    return cast(asyncpg.Pool, request.app.state.pool)


Pool = Annotated[asyncpg.Pool, Depends(get_pool)]


def get_app_settings(request: Request) -> Settings:
    """`app.state.settings` if set, else the process settings. Tests override this."""
    settings = getattr(request.app.state, "settings", None)
    return settings if isinstance(settings, Settings) else get_settings()


AppSettings = Annotated[Settings, Depends(get_app_settings)]


async def _build_storage(app: FastAPI, settings: Settings) -> Storage:
    """Build S3Storage once per app. boto3 client setup blocks, so it runs in a thread."""
    storage = getattr(app.state, "storage", None)
    if storage is not None:
        return cast(Storage, storage)
    lock = getattr(app.state, "storage_lock", None)
    if lock is None:  # no await between the check and the set, so this is race-free
        lock = app.state.storage_lock = asyncio.Lock()
    async with lock:
        storage = getattr(app.state, "storage", None)
        if storage is None:
            from cutline_core.storage_s3 import S3Storage

            storage = await asyncio.to_thread(S3Storage.from_settings, settings)
            app.state.storage = storage
    return cast(Storage, storage)


async def get_storage(request: Request, settings: AppSettings) -> Storage:
    """`app.state.storage` if set (tests set InMemoryStorage), else S3Storage from settings."""
    return await _build_storage(request.app, settings)


StorageDep = Annotated[Storage, Depends(get_storage)]


def get_email_sender(request: Request, settings: AppSettings) -> EmailSender:
    """`app.state.email_sender` if set, else the backend the settings name."""
    sender = getattr(request.app.state, "email_sender", None)
    return cast(EmailSender, sender) if sender is not None else sender_for(settings)


Email = Annotated[EmailSender, Depends(get_email_sender)]


@asynccontextmanager
async def track_a_startup(app: FastAPI) -> AsyncIterator[None]:
    """Router lifespan (FastAPI merges it into the app's).

    Refuses to start with an email backend that would leak sign-in links, and builds the
    storage client before the first request instead of during it.
    """
    settings = getattr(app.state, "settings", None)
    settings = settings if isinstance(settings, Settings) else get_settings()
    check_email_config(settings)
    if getattr(app.state, "email_sender", None) is None:
        app.state.email_sender = sender_for(settings)
    await _build_storage(app, settings)
    yield


async def db_error_guard() -> AsyncIterator[None]:
    """Router dependency: turn lost database races into clean answers instead of 500s.

    A deadlock or serialization failure means a concurrent request won: 409, try again.
    A foreign-key violation means the project was deleted mid-request: 404.
    """
    try:
        yield
    except (asyncpg.DeadlockDetectedError, asyncpg.SerializationError) as exc:
        raise ApiError(409, "conflict", "A concurrent change got there first; try again") from exc
    except asyncpg.ForeignKeyViolationError as exc:
        raise ApiError(404, "not_found", "Project not found") from exc


DbErrorGuard = Depends(db_error_guard)


def client_ip(request: Request, settings: AppSettings) -> str:
    """The caller's IP. Proxy headers count only with trust_proxy (they are client-settable).

    Fly-Client-IP is set by Fly's edge. X-Forwarded-For is appended to by each proxy, so its
    leftmost entry is whatever the client sent; the rightmost entry is the one our proxy added.
    """
    if settings.trust_proxy:
        fly = request.headers.get("fly-client-ip", "").strip()
        if fly:
            return fly
        forwarded = [p.strip() for p in request.headers.get("x-forwarded-for", "").split(",") if p.strip()]
        if forwarded:
            return forwarded[-1]
    return request.client.host if request.client else "unknown"


ClientIp = Annotated[str, Depends(client_ip)]


class SlidingWindowLimiter:
    """In-process sliding-window counter per key. Per api instance, so a soft limit."""

    MAX_KEYS = 100_000

    def __init__(self) -> None:
        self._hits: dict[str, deque[float]] = {}

    def allow(self, key: str, *, limit: int, window_s: float, now: float | None = None) -> bool:
        now = time.monotonic() if now is None else now
        if len(self._hits) > self.MAX_KEYS:
            self._prune(now - window_s)
        hits = self._hits.setdefault(key, deque())
        while hits and hits[0] <= now - window_s:
            hits.popleft()
        if len(hits) >= limit:
            return False
        hits.append(now)
        return True

    def _prune(self, cutoff: float) -> None:
        for key in [k for k, h in self._hits.items() if not h or h[-1] <= cutoff]:
            del self._hits[key]


def get_ip_limiter(request: Request) -> SlidingWindowLimiter:
    limiter = getattr(request.app.state, "ip_limiter", None)
    if limiter is None:
        limiter = request.app.state.ip_limiter = SlidingWindowLimiter()
    return cast(SlidingWindowLimiter, limiter)


IpLimiter = Annotated[SlidingWindowLimiter, Depends(get_ip_limiter)]


class BodySizeLimit:
    """ASGI middleware: 413 for request bodies over `max_bytes`, declared or streamed.

    Not installed yet: app.py is outside Track A. Install with
    `app.add_middleware(BodySizeLimit, max_bytes=settings.max_request_body_bytes)`.
    """

    def __init__(self, app: ASGIApp, *, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        for name, value in scope.get("headers", []):
            if name == b"content-length":
                try:
                    declared = int(value)
                except ValueError:
                    declared = -1
                if declared < 0 or declared > self.max_bytes:
                    await self._reject(scope, receive, send)
                    return
        seen = 0
        started = rejected = False

        async def limited_receive() -> Message:
            nonlocal seen, rejected
            message = await receive()
            if message["type"] == "http.request":
                seen += len(message.get("body", b""))
                if seen > self.max_bytes:
                    # Answer now: FastAPI turns any error while reading the body into a 400,
                    # which tracking_send then drops.
                    if not started and not rejected:
                        rejected = True
                        await self._reject(scope, receive, send)
                    raise _BodyTooLarge
            return message

        async def tracking_send(message: Message) -> None:
            nonlocal started
            if rejected:
                return
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except _BodyTooLarge:
            pass

    async def _reject(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = error_json(413, "body_too_large", "The request body is too large")
        await response(scope, receive, send)


class _BodyTooLarge(Exception):
    pass
