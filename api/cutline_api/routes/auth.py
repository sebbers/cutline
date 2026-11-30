"""Magic-link auth and sessions. Owned by Track A (API core)."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Security, status
from fastapi.security import APIKeyCookie

from cutline_api.errors import AUTHED, NOT_IMPLEMENTED, not_implemented
from cutline_core.models import MagicLinkRequest, MagicLinkVerifyRequest, OkResponse, SessionResponse, User
from cutline_core.models.auth import SESSION_COOKIE

session_cookie = APIKeyCookie(name=SESSION_COOKIE, auto_error=False, description="HttpOnly session cookie")


async def current_user(token: Annotated[str | None, Security(session_cookie)]) -> User:
    """The signed-in user, or 401. Every owned route depends on this (C8)."""
    del token
    not_implemented()


CurrentUser = Annotated[User, Depends(current_user)]

router = APIRouter(prefix="/v1/auth", tags=["auth"], responses=NOT_IMPLEMENTED)


@router.post(
    "/magic-link",
    status_code=status.HTTP_202_ACCEPTED,
    summary="Email a sign-in link",
    description="Always 202, whether or not the address has an account.",
)
async def request_magic_link(body: MagicLinkRequest) -> OkResponse:
    del body
    not_implemented()


@router.post(
    "/verify",
    summary="Exchange a magic-link token for a session cookie",
    responses={400: {"description": "Token unknown, used or expired"}},
)
async def verify_magic_link(body: MagicLinkVerifyRequest) -> SessionResponse:
    del body
    not_implemented()


@router.post("/logout", summary="End the current session", responses=AUTHED)
async def logout(user: CurrentUser) -> OkResponse:
    del user
    not_implemented()


@router.get("/me", summary="The signed-in user", responses=AUTHED)
async def me(user: CurrentUser) -> User:
    del user
    not_implemented()
