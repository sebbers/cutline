from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field

from cutline_core.models.common import ApiModel, ErrorBody, Ms, StrictNonNegInt, StrictPosInt
from cutline_core.timeline import PauseCut as TimelinePauseCut
from cutline_core.timeline import WordCut as TimelineWordCut


class WordCut(ApiModel):
    """Removes words [start_word, end_word) (half-open). See docs/timeline.md."""

    kind: Literal["words"]
    start_word: StrictNonNegInt
    end_word: StrictNonNegInt

    def to_timeline(self) -> TimelineWordCut:
        return TimelineWordCut(start_word=self.start_word, end_word=self.end_word)


class PauseCut(ApiModel):
    """Removes [start_ms, end_ms) inside gap `gap` (the silence before word `gap`)."""

    kind: Literal["pause"]
    gap: StrictNonNegInt
    start_ms: Ms
    end_ms: Ms

    def to_timeline(self) -> TimelinePauseCut:
        return TimelinePauseCut(gap=self.gap, start_ms=self.start_ms, end_ms=self.end_ms)


Cut = Annotated[WordCut | PauseCut, Field(discriminator="kind")]


class Edit(ApiModel):
    """The current edit of a project.

    Saved revisions start at 1 and only go up. Before the first save, GET returns
    revision 0 with no cuts, no base transcript version and no created_at.
    """

    project_id: UUID
    revision: StrictNonNegInt = Field(description="Only goes up. 0 means no edit saved yet.")
    base_transcript_version: int | None = Field(description="Null only at revision 0")
    transcript_id: UUID | None = Field(
        default=None, description="The transcript the cuts index into. Null at revision 0"
    )
    cuts: list[Cut]
    created_at: datetime | None = None


class EditSaveRequest(ApiModel):
    base_revision: StrictNonNegInt = Field(description="The revision this edit was made from (C6)")
    base_transcript_version: StrictPosInt
    cuts: list[Cut] = Field(max_length=20000)


class EditConflictResponse(ApiModel):
    """409 body when base_revision is stale: the current edit, so the client can rebase."""

    error: ErrorBody
    current: Edit
