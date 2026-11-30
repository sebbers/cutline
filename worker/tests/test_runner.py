from __future__ import annotations

import subprocess
import sys

import pytest

from cutline_core.settings import Settings
from cutline_worker.runner import run

pytestmark = pytest.mark.db


async def test_runner_connects_and_exits_cleanly() -> None:
    assert await run() == 0


async def test_runner_reports_unreachable_database() -> None:
    # Port 1 refuses connections immediately.
    settings = Settings(database_url="postgresql://nobody:nothing@127.0.0.1:1/none")
    assert await run(settings) == 1


def test_worker_process_exits_zero_without_loading_whisper() -> None:
    code = (
        "import sys, asyncio\n"
        "from cutline_worker import runner, probe, peaks, transcribe, export\n"
        "rc = asyncio.run(runner.run())\n"
        "assert 'faster_whisper' not in sys.modules, 'faster_whisper was imported'\n"
        "sys.exit(rc)\n"
    )
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stderr
