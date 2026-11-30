"""Outgoing email. Only magic links for now.

The api depends on the `EmailSender` protocol and gets one from `sender_for(settings)`:
- `LogEmailSender` ("log"): writes the link to the log. Dev only: `sender_for` refuses it
  in prod or with a public_base_url that isn't localhost, because the log would then hold
  live sign-in links.
- `OutboxEmailSender` ("outbox"): writes each message as a JSON file into
  `email_outbox_dir`, where the browser end-to-end tests (web/e2e) read the links. Refused
  exactly like "log", plus it needs the folder.
- `UnconfiguredEmailSender` ("none"): no provider yet; sending raises `EmailUnavailable`.
- `RecordingEmailSender`: the test fake.
A real provider is wired up at deploy time (Phase 5).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import uuid
from dataclasses import dataclass, field
from ipaddress import ip_address
from pathlib import Path
from typing import Protocol
from urllib.parse import urlsplit

from cutline_core.settings import Settings

log = logging.getLogger("cutline.email")


class EmailSender(Protocol):
    async def send_magic_link(self, *, to: str, link: str) -> None: ...


class EmailUnavailable(Exception):
    """No email provider is configured, so no link can be sent."""


class UnsafeEmailConfig(RuntimeError):
    """The settings would write live sign-in links somewhere they must not go."""


class LogEmailSender:
    """Dev sender: logs the sign-in link so you can click it from the terminal."""

    async def send_magic_link(self, *, to: str, link: str) -> None:
        log.warning("magic link for %s: %s", to, link)


class OutboxEmailSender:
    """Test sender: one JSON file per message, `{"to", "link", "sent_at"}`, in a folder.

    The file appears atomically (written under a temporary name, then renamed), and its
    name starts with the send time in nanoseconds, so sorting the names sorts the messages.
    """

    def __init__(self, folder: Path) -> None:
        self.folder = folder

    async def send_magic_link(self, *, to: str, link: str) -> None:
        await asyncio.to_thread(self._write, to, link)

    def _write(self, to: str, link: str) -> None:
        self.folder.mkdir(parents=True, exist_ok=True)
        name = f"{time.time_ns():020d}-{uuid.uuid4().hex[:8]}.json"
        tmp = self.folder / f".{name}.tmp"
        tmp.write_text(json.dumps({"to": to, "link": link, "sent_at": time.time()}), encoding="utf-8")
        os.replace(tmp, self.folder / name)


class UnconfiguredEmailSender:
    async def send_magic_link(self, *, to: str, link: str) -> None:
        raise EmailUnavailable("no email provider is configured")


def _is_loopback_url(url: str) -> bool:
    host = urlsplit(url).hostname or ""
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


# Backends that write live sign-in links somewhere readable (the log, a folder).
_DEV_ONLY_BACKENDS = ("log", "outbox")


def check_email_config(settings: Settings) -> None:
    """Raise UnsafeEmailConfig if a dev-only backend could leak links. The api runs this at startup."""
    backend = settings.email_backend
    if backend in _DEV_ONLY_BACKENDS and (
        settings.env == "prod" or not _is_loopback_url(settings.public_base_url)
    ):
        where = "to the log" if backend == "log" else "to files"
        raise UnsafeEmailConfig(
            f"CUTLINE_EMAIL_BACKEND={backend} writes live sign-in links {where}. It is allowed only "
            "outside prod with a localhost CUTLINE_PUBLIC_BASE_URL; set CUTLINE_EMAIL_BACKEND=none "
            "until a provider is configured."
        )
    if backend == "outbox" and not settings.email_outbox_dir:
        raise UnsafeEmailConfig("CUTLINE_EMAIL_BACKEND=outbox needs CUTLINE_EMAIL_OUTBOX_DIR.")


def sender_for(settings: Settings) -> EmailSender:
    check_email_config(settings)
    if settings.email_backend == "log":
        return LogEmailSender()
    if settings.email_backend == "outbox":
        assert settings.email_outbox_dir  # checked above
        return OutboxEmailSender(Path(settings.email_outbox_dir))
    return UnconfiguredEmailSender()


@dataclass(frozen=True, slots=True)
class SentEmail:
    to: str
    link: str


@dataclass
class RecordingEmailSender:
    """Test fake: keeps every message in memory."""

    sent: list[SentEmail] = field(default_factory=list)

    async def send_magic_link(self, *, to: str, link: str) -> None:
        self.sent.append(SentEmail(to=to, link=link))

    def last_link_to(self, to: str) -> str:
        for msg in reversed(self.sent):
            if msg.to == to:
                return msg.link
        raise LookupError(f"no email sent to {to}")
