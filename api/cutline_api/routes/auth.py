"""Magic-link auth and sessions. Owned by Track A (API core).

Both the magic-link token and the session token are 256-bit random strings. Only their
SHA-256 hashes are stored, so a database leak gives no way in.
"""

from __future__ import annotations

import logging
import secrets
from typing import Annotated
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Response, Security, status
from fastapi.security import APIKeyCookie

from cutline_api.deps import AppSettings, ClientIp, DbErrorGuard, Email, IpLimiter, Pool
from cutline_api.errors import AUTHED, NOT_IMPLEMENTED, ApiError, _error
from cutline_core.email import EmailUnavailable
from cutline_core.models import MagicLinkRequest, MagicLinkVerifyRequest, OkResponse, SessionResponse, User
from cutline_core.models.auth import SESSION_COOKIE
from cutline_core.queries import users as users_q
from cutline_core.settings import Settings

log = logging.getLogger("cutline.api.auth")

session_cookie = APIKeyCookie(name=SESSION_COOKIE, auto_error=False, description="HttpOnly session cookie")

SessionToken = Annotated[str | None, Security(session_cookie)]


def _unauthorized() -> ApiError:
    return ApiError(401, "unauthorized", "Sign in first")


async def current_user(token: SessionToken, pool: Pool) -> User:
    """The signed-in user, or 401. Every owned route depends on this (C8)."""
    if not token:
        raise _unauthorized()
    user = await users_q.user_for_session(pool, users_q.hash_token(token))
    if user is None:
        raise _unauthorized()
    return user


CurrentUser = Annotated[User, Depends(current_user)]

router = APIRouter(prefix="/v1/auth", tags=["auth"], responses=NOT_IMPLEMENTED, dependencies=[DbErrorGuard])

# Purge old links on about one request in this many.
PURGE_ONE_IN = 20


def normalize_email(email: str) -> str:
    return email.strip().lower()


def _clear_cookie(response: Response, settings: Settings) -> None:
    response.delete_cookie(
        SESSION_COOKIE, path="/", httponly=True, samesite="lax", secure=settings.session_cookie_secure
    )


@router.post(
    "/magic-link",
    status_code=status.HTTP_202_ACCEPTED,
    summary="Email a sign-in link",
    description=(
        "202 whether or not the address has an account, and also when the address (or the "
        "whole service) has asked for too many links recently, in which case no email is sent. "
        "Too many requests from one IP get 429."
    ),
    responses={
        429: _error("Too many sign-in requests from this IP"),
        503: _error("No email provider is configured"),
    },
)
async def request_magic_link(
    body: MagicLinkRequest,
    pool: Pool,
    settings: AppSettings,
    sender: Email,
    ip: ClientIp,
    limiter: IpLimiter,
) -> OkResponse:
    window = settings.magic_link_rate_window_s
    if not limiter.allow(f"magic-link:{ip}", limit=settings.magic_link_ip_rate_limit, window_s=window):
        raise ApiError(429, "rate_limited", "Too many sign-in requests; try again later")
    email = normalize_email(body.email)
    token = secrets.token_urlsafe(32)
    async with pool.acquire() as conn:
        outcome = await users_q.create_magic_link_if_allowed(
            conn,
            email=email,
            token_hash=users_q.hash_token(token),
            ttl_s=settings.magic_link_ttl_s,
            rate_limit=settings.magic_link_rate_limit,
            rate_window_s=window,
            global_limit=settings.magic_link_global_rate_limit,
            purge=secrets.randbelow(PURGE_ONE_IN) == 0,
        )
    if outcome == "global_limited":
        log.warning("global magic-link limit reached; not sending")
    if outcome == "created":
        link = (
            f"{settings.public_base_url.rstrip('/')}{settings.magic_link_path}?{urlencode({'token': token})}"
        )
        try:
            await sender.send_magic_link(to=email, link=link)
        except EmailUnavailable as exc:
            raise ApiError(503, "email_unavailable", "Sign-in email is not available right now") from exc
    return OkResponse()


@router.post(
    "/verify",
    summary="Exchange a magic-link token for a session cookie",
    description=(
        "A token works once, and using it also cancels the address's other outstanding links. "
        "The account is created on first sign-in."
    ),
    responses={400: _error("Token unknown, used or expired")},
)
async def verify_magic_link(
    body: MagicLinkVerifyRequest, response: Response, pool: Pool, settings: AppSettings
) -> SessionResponse:
    session_token = secrets.token_urlsafe(32)
    async with pool.acquire() as conn, conn.transaction():
        email = await users_q.consume_magic_link(conn, users_q.hash_token(body.token))
        if email is None:
            raise ApiError(400, "invalid_token", "This sign-in link is invalid, used or expired")
        user = await users_q.get_or_create_user(conn, email)
        expires_at = await users_q.create_session(
            conn, user_id=user.id, token_hash=users_q.hash_token(session_token), ttl_s=settings.session_ttl_s
        )
    response.set_cookie(
        SESSION_COOKIE,
        session_token,
        max_age=settings.session_ttl_s,
        path="/",
        httponly=True,
        samesite="lax",
        secure=settings.session_cookie_secure,
    )
    return SessionResponse(user=user, expires_at=expires_at)


@router.post(
    "/logout",
    summary="End the current session",
    description="Revokes the session if there is one, and always clears the cookie.",
)
async def logout(token: SessionToken, response: Response, pool: Pool, settings: AppSettings) -> OkResponse:
    if token:
        await users_q.revoke_session(pool, users_q.hash_token(token))
    _clear_cookie(response, settings)
    return OkResponse()


@router.get("/me", summary="The signed-in user", responses=AUTHED)
async def me(user: CurrentUser) -> User:
    return user
