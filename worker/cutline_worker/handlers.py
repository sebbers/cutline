"""Job handler registry. Owned by Track C (probe, transcribe, peaks); Track H adds export.

The runner (Track B) looks up `HANDLERS[job.kind]` and calls it with a JobContext.
A kind with no handler fails permanently.
"""

from __future__ import annotations

from cutline_core.models.jobs import JobKind
from cutline_core.queue import Handler

HANDLERS: dict[JobKind, Handler] = {}
