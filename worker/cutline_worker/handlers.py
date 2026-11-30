"""Job handler registry. Owned by Track C (probe, transcribe, peaks); Track H adds export.

The runner (Track B) looks up `HANDLERS[job.kind]` and calls it with a JobContext.
A kind with no handler fails permanently.
"""

from __future__ import annotations

from cutline_core.models.jobs import JobKind
from cutline_core.queue import Handler
from cutline_worker.peaks import peaks_handler
from cutline_worker.probe import probe_handler
from cutline_worker.transcribe import transcribe_handler

HANDLERS: dict[JobKind, Handler] = {
    "probe": probe_handler,
    "peaks": peaks_handler,
    "transcribe": transcribe_handler,
}
