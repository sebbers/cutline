from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from cutline_core.models.common import ApiModel

JobKind = Literal["probe", "transcribe", "peaks", "export"]
# A job waiting for a retry is "queued" with attempts > 0 and run_after in the future.
JobState = Literal["queued", "running", "succeeded", "dead"]


class Job(ApiModel):
    id: UUID
    kind: JobKind
    state: JobState
    attempts: int
    max_attempts: int
    project_id: UUID | None = None
    last_error: str | None = None
    created_at: datetime
    updated_at: datetime
    finished_at: datetime | None = None
