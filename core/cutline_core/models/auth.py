from __future__ import annotations

from datetime import datetime
from uuid import UUID

from pydantic import EmailStr, Field

from cutline_core.models.common import ApiModel

# The session token travels only in this HttpOnly cookie. A constant, not a setting,
# because it is part of the published API contract.
SESSION_COOKIE = "cutline_session"


class MagicLinkRequest(ApiModel):
    email: EmailStr


class MagicLinkVerifyRequest(ApiModel):
    token: str = Field(min_length=16, max_length=256)


class User(ApiModel):
    id: UUID
    email: str
    created_at: datetime


class SessionResponse(ApiModel):
    """Returned by verify. The session itself travels in an HttpOnly cookie."""

    user: User
    expires_at: datetime
