"""FastAPI dependencies shared by all routers."""

from __future__ import annotations

from typing import Annotated, cast

import asyncpg
from fastapi import Depends, Request

from cutline_core.email import EmailSender, LogEmailSender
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


def get_storage(request: Request, settings: AppSettings) -> Storage:
    """`app.state.storage` if set, else an S3Storage built from settings on first use."""
    storage = getattr(request.app.state, "storage", None)
    if storage is None:
        from cutline_core.storage_s3 import S3Storage

        storage = S3Storage.from_settings(settings)
        request.app.state.storage = storage
    return cast(Storage, storage)


StorageDep = Annotated[Storage, Depends(get_storage)]


def get_email_sender(request: Request) -> EmailSender:
    """`app.state.email_sender` if set, else the dev sender that logs links."""
    sender = getattr(request.app.state, "email_sender", None)
    return cast(EmailSender, sender) if sender is not None else LogEmailSender()


Email = Annotated[EmailSender, Depends(get_email_sender)]
