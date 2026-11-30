"""Outgoing email. Only magic links for now.

The api depends on the `EmailSender` protocol. `LogEmailSender` is the dev default: it
writes the link to the log instead of sending it. `RecordingEmailSender` is the test fake.
A real provider is wired up at deploy time (Phase 5).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Protocol

log = logging.getLogger("cutline.email")


class EmailSender(Protocol):
    async def send_magic_link(self, *, to: str, link: str) -> None: ...


class LogEmailSender:
    """Dev sender: logs the sign-in link so you can click it from the terminal."""

    async def send_magic_link(self, *, to: str, link: str) -> None:
        log.warning("magic link for %s: %s", to, link)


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
