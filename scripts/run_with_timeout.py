#!/usr/bin/env python3
"""Run a command with a hard wall-clock limit that kills its whole process group.

    python3 scripts/run_with_timeout.py SECONDS -- CMD [ARGS...]

macOS has neither `timeout` nor `gtimeout` by default, so every test command in the
Makefile goes through this script (on every OS, so behaviour is identical in CI).

The command runs in its own session, so it and everything it spawns (pytest workers,
vitest forks, uvicorn, ...) share one process group. When the limit is hit the group
gets SIGTERM, then SIGKILL after a short grace period, and this script exits 124 (the
same code as GNU timeout). Ctrl-C or SIGTERM to this script is forwarded to the group.
Standard library only.
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import time

GRACE_SECONDS = 5.0
TIMEOUT_EXIT = 124


def _kill_group(pgid: int, sig: int) -> None:
    try:
        os.killpg(pgid, sig)
    except ProcessLookupError:
        pass


def main(argv: list[str]) -> int:
    if len(argv) < 3 or argv[1] != "--":
        print(__doc__, file=sys.stderr)
        return 2
    try:
        limit = float(argv[0])
    except ValueError:
        print(f"run_with_timeout: bad limit {argv[0]!r}", file=sys.stderr)
        return 2
    cmd = argv[2:]

    proc = subprocess.Popen(cmd, start_new_session=True)
    pgid = proc.pid

    def forward(signum: int, _frame: object) -> None:
        _kill_group(pgid, signum)

    signal.signal(signal.SIGINT, forward)
    signal.signal(signal.SIGTERM, forward)

    deadline = time.monotonic() + limit
    try:
        return proc.wait(timeout=max(0.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        pass

    print(
        f"\nrun_with_timeout: {' '.join(cmd)!r} exceeded {limit:g}s; killing its process group",
        file=sys.stderr,
    )
    _kill_group(pgid, signal.SIGTERM)
    try:
        proc.wait(timeout=GRACE_SECONDS)
    except subprocess.TimeoutExpired:
        pass
    # Kill stragglers in the group even if the leader already exited.
    _kill_group(pgid, signal.SIGKILL)
    proc.wait()
    return TIMEOUT_EXIT


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
