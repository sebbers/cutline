"""Worker entry point. Owned by Track B (job queue).

Phase 0 skeleton: connect to Postgres, check it answers, and exit cleanly. Track B
replaces `run` with the claim / heartbeat / retry loop from cutline_core.queue.
Nothing here imports faster-whisper; transcription code loads it lazily.
"""

from __future__ import annotations

import asyncio
import logging
import sys

import asyncpg

from cutline_core.db import pool_context
from cutline_core.queries import health
from cutline_core.settings import Settings, get_settings

log = logging.getLogger("cutline_worker")


async def run(settings: Settings | None = None) -> int:
    """Connect, ping, disconnect. Returns a process exit code."""
    s = settings or get_settings()
    try:
        async with pool_context(s) as pool:
            if not await health.ping(pool):
                log.error("database did not answer")
                return 1
    except (OSError, TimeoutError, asyncpg.PostgresError) as exc:
        log.error("cannot connect to the database: %s", exc)
        return 1
    log.info("connected to the database; no job loop yet (Phase 0), exiting")
    return 0


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    sys.exit(asyncio.run(run()))


if __name__ == "__main__":
    main()
