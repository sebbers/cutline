"""Live events: one LISTEN connection, fanned out to each user's open SSE streams.

Owned by Track B (job queue). The worker and the api publish with
`cutline_core.queue.publish_event` (NOTIFY on EVENTS_CHANNEL, delivered on commit).
The hub holds one dedicated asyncpg connection that LISTENs on that channel, decodes
each payload and puts it on the queue of every open stream for that user_id.

- Each stream's queue is bounded. A client too slow to drain it is dropped (its
  stream ends and the browser's EventSource reconnects), never buffered forever.
- If the LISTEN connection is lost it is reopened with exponential backoff, and a
  periodic `SELECT 1` catches connections that die without a clean close. NOTIFYs
  sent while nothing was listening are gone (Postgres doesn't queue them), so after
  a reconnect the hub ends every open stream: each browser reconnects and does a
  catch-up poll of GET /v1/jobs/{id} (and the media and export routes).
- Shutdown. Uvicorn waits for open responses to finish before it runs the lifespan
  shutdown, so an SSE stream would hold the server up forever. The hub therefore
  wraps `uvicorn.Server.handle_exit` (the SIGINT/SIGTERM handler, the same hook
  sse-starlette uses) to end every stream as soon as shutdown begins, and each
  stream also ends by itself after `max_stream_seconds` (EventSource reconnects),
  which bounds shutdown under any other server.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import random
import weakref
from collections.abc import Callable
from dataclasses import dataclass
from typing import cast
from uuid import UUID

import asyncpg
from fastapi import Request
from pydantic import ValidationError

from cutline_api.errors import ApiError
from cutline_core.models.events import ServerEvent
from cutline_core.queue import EVENTS_CHANNEL

log = logging.getLogger("cutline_api.events")

DEFAULT_QUEUE_SIZE = 64
DEFAULT_KEEPALIVE_SECONDS = 15.0
DEFAULT_MAX_STREAM_SECONDS = 300.0

# Hubs to tell when the server starts shutting down, with their event loops.
_LIVE_HUBS: weakref.WeakKeyDictionary[EventsHub, asyncio.AbstractEventLoop] = weakref.WeakKeyDictionary()


def _install_uvicorn_exit_hook() -> None:
    """End SSE streams when uvicorn begins a graceful shutdown (see the module docstring)."""
    try:
        from uvicorn.server import Server
    except ImportError:  # pragma: no cover - uvicorn is a dependency of the api
        return
    original = Server.handle_exit
    if getattr(original, "_cutline_events_hook", False):
        return

    def handle_exit(self: Server, sig: int, frame: object) -> None:
        for hub, loop in list(_LIVE_HUBS.items()):
            # Called from a signal handler: hand the work to the hub's loop.
            with contextlib.suppress(RuntimeError):  # the loop is already closed
                loop.call_soon_threadsafe(hub.begin_shutdown)
        original(self, sig, frame)  # type: ignore[arg-type]

    handle_exit._cutline_events_hook = True  # type: ignore[attr-defined]
    Server.handle_exit = handle_exit  # type: ignore[method-assign]


@dataclass(frozen=True, slots=True)
class SseMessage:
    event: str
    data: str  # one line of JSON

    def encode(self) -> str:
        return f"event: {self.event}\ndata: {self.data}\n\n"


class Subscription:
    """One open SSE stream's inbox."""

    def __init__(self, user_id: UUID, maxsize: int) -> None:
        self.user_id = user_id
        self.maxsize = maxsize
        # One extra slot so the end-of-stream marker always fits.
        self._queue: asyncio.Queue[SseMessage | None] = asyncio.Queue(maxsize + 1)
        self.closed = False

    def _offer(self, message: SseMessage) -> bool:
        """Queue a message; False if the inbox is full (the client is too slow)."""
        if self.closed:
            return True
        if self._queue.qsize() >= self.maxsize:
            return False
        self._queue.put_nowait(message)
        return True

    def _close(self) -> None:
        if not self.closed:
            self.closed = True
            # Drop anything unsent: a closed stream only needs to see the end marker.
            while not self._queue.empty():
                self._queue.get_nowait()
            self._queue.put_nowait(None)

    async def get(self) -> SseMessage | None:
        """The next message, or None once the stream should end."""
        return await self._queue.get()


class EventsHub:
    def __init__(
        self,
        dsn: str,
        *,
        queue_size: int = DEFAULT_QUEUE_SIZE,
        keepalive_seconds: float = DEFAULT_KEEPALIVE_SECONDS,
        max_stream_seconds: float = DEFAULT_MAX_STREAM_SECONDS,
        reconnect_min_seconds: float = 0.2,
        reconnect_max_seconds: float = 10.0,
        health_check_seconds: float = 10.0,
    ) -> None:
        self.dsn = dsn
        self.queue_size = queue_size
        self.keepalive_seconds = keepalive_seconds
        self.max_stream_seconds = max_stream_seconds
        self.closing = False  # shutting down: streams end and new ones end at once
        self.reconnect_min_seconds = reconnect_min_seconds
        self.reconnect_max_seconds = reconnect_max_seconds
        self.health_check_seconds = health_check_seconds
        self.connected = asyncio.Event()
        self.connections = 0  # successful LISTEN connections so far
        self.server_pid: int | None = None
        self._subs: dict[UUID, set[Subscription]] = {}
        self._task: asyncio.Task[None] | None = None

    # --- lifecycle -------------------------------------------------------------------

    async def start(self) -> None:
        """Start listening in the background. Doesn't wait for the database."""
        if self._task is None:
            self.closing = False
            _install_uvicorn_exit_hook()
            _LIVE_HUBS[self] = asyncio.get_running_loop()
            self._task = asyncio.create_task(self._supervise(), name="events-hub")

    def begin_shutdown(self) -> None:
        """End every open stream, and every stream opened from now on."""
        if not self.closing:
            log.info("server shutting down: ending %d event stream(s)", self.subscriber_count())
        self.closing = True
        self.close_all()

    def close_all(self) -> None:
        for subs in list(self._subs.values()):
            for sub in list(subs):
                self.unsubscribe(sub)

    async def stop(self) -> None:
        _LIVE_HUBS.pop(self, None)
        self.closing = True
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        self.close_all()

    # --- subscriptions ---------------------------------------------------------------

    def subscribe(self, user_id: UUID) -> Subscription:
        sub = Subscription(user_id, self.queue_size)
        if self.closing:
            sub._close()  # the stream ends at once; the client retries elsewhere or later
            return sub
        self._subs.setdefault(user_id, set()).add(sub)
        return sub

    def unsubscribe(self, sub: Subscription) -> None:
        sub._close()
        subs = self._subs.get(sub.user_id)
        if subs is not None:
            subs.discard(sub)
            if not subs:
                del self._subs[sub.user_id]

    def subscriber_count(self, user_id: UUID | None = None) -> int:
        if user_id is not None:
            return len(self._subs.get(user_id, ()))
        return sum(len(s) for s in self._subs.values())

    # --- fan-out ---------------------------------------------------------------------

    def _on_notify(self, _conn: object, _pid: int, _channel: str, payload: object) -> None:
        try:
            raw = json.loads(cast(str, payload))
            user_id = UUID(raw["user_id"])
            event = ServerEvent.model_validate(raw["event"])
        except (ValueError, KeyError, TypeError, ValidationError) as exc:
            log.warning("ignoring a malformed event payload: %s", exc)
            return
        subs = self._subs.get(user_id)
        if not subs:
            return
        message = SseMessage(event=event.root.type, data=event.model_dump_json())
        for sub in list(subs):
            if not sub._offer(message):
                log.warning("dropping a slow event stream for user %s", user_id)
                self.unsubscribe(sub)

    # --- the LISTEN connection -------------------------------------------------------

    async def _supervise(self) -> None:
        backoff = self.reconnect_min_seconds
        while True:
            conn: asyncpg.Connection | None = None
            try:
                conn = await asyncpg.connect(self.dsn, timeout=10)
                lost = asyncio.Event()
                conn.add_termination_listener(_setter(lost))
                await conn.add_listener(EVENTS_CHANNEL, self._on_notify)
                self.server_pid = conn.get_server_pid()
                self.connections += 1
                self.connected.set()
                if self.connections > 1:
                    # Events may have been missed while nothing was listening: end
                    # the streams so every client reconnects and polls to catch up.
                    log.info("reconnected; ending %d stream(s) for a catch-up", self.subscriber_count())
                    self.close_all()
                backoff = self.reconnect_min_seconds
                log.info("listening for events (backend pid %s)", self.server_pid)
                while not lost.is_set():
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(lost.wait(), self.health_check_seconds)
                    if not lost.is_set():
                        await asyncio.wait_for(conn.execute("SELECT 1"), 5)
                log.warning("the events LISTEN connection closed")
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("events LISTEN connection failed: %s", exc)
            finally:
                self.connected.clear()
                self.server_pid = None
                if conn is not None and not conn.is_closed():
                    conn.terminate()
            await asyncio.sleep(backoff * random.uniform(0.5, 1.0))
            backoff = min(backoff * 2, self.reconnect_max_seconds)


def _setter(event: asyncio.Event) -> Callable[[object], None]:
    def set_event(_conn: object) -> None:
        event.set()

    return set_event


def get_events_hub(request: Request) -> EventsHub:
    """The hub started in the app lifespan."""
    hub = getattr(request.app.state, "events_hub", None)
    if not isinstance(hub, EventsHub):
        raise ApiError(503, "unavailable", "Live events are not available")
    return hub
