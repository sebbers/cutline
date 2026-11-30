"""Outgoing email. Only magic links for now.

The api depends on the `EmailSender` protocol and gets one from `sender_for(settings)`:
- `LogEmailSender` ("log"): writes the link to the log. Dev only: `sender_for` refuses it
  in prod or with a public_base_url that isn't localhost, because the log would then hold
  live sign-in links.
- `UnconfiguredEmailSender` ("none"): no provider yet; sending raises `EmailUnavailable`.
- `RecordingEmailSender`: the test fake.
A real provider is wired up at deploy time (Phase 5).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from ipaddress import ip_address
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


def check_email_config(settings: Settings) -> None:
    """Raise UnsafeEmailConfig if the log backend could leak links. The api runs this at startup."""
    if settings.email_backend == "log" and (
        settings.env == "prod" or not _is_loopback_url(settings.public_base_url)
    ):
        raise UnsafeEmailConfig(
            "CUTLINE_EMAIL_BACKEND=log writes live sign-in links to the log. It is allowed only "
            "outside prod with a localhost CUTLINE_PUBLIC_BASE_URL; set CUTLINE_EMAIL_BACKEND=none "
            "until a provider is configured."
        )


def sender_for(settings: Settings) -> EmailSender:
    check_email_config(settings)
    if settings.email_backend == "log":
        return LogEmailSender()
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
