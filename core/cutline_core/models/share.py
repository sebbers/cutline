"""Share links: a public, revocable link that plays one rendered export.

Privacy rule. A share link must never let a viewer fetch the uncut source or read a cut
word. So a link points at a specific **ready export** of the same project
(`share_links.export_id`, NOT NULL, ON DELETE CASCADE), never at the source media or
at a bare revision, and the public view (`PublicShare`) carries only:

- presigned URLs to that export's rendered file and to its WebVTT of the edit;
- the kept words, re-timed to edited time, with no word indices (an index gap would
  reveal that, and how many, words were cut).

No source key, source URL, peaks, cut list, kept-range list or source time is ever part
of it. The api (Track I) creates a link only for a `ready` export whose project is the
link's project; the database enforces the project and revision match with a composite
foreign key, and a ready export never changes again. Revoking sets `revoked_at` and
keeps the row; a revoked or unknown token answers 404 (C8).
"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from pydantic import Field

from cutline_core.models.common import ApiModel, Ms


class ShareLinkCreate(ApiModel):
    export_id: UUID = Field(description="A ready export of this project; the link plays only that file")


class ShareLink(ApiModel):
    id: UUID
    project_id: UUID
    export_id: UUID
    revision: int = Field(description="The edit revision of the export (derived, for display)")
    token: str
    url: str = Field(description="The public page URL for this link")
    created_at: datetime
    revoked_at: datetime | None = None


class ShareLinkList(ApiModel):
    items: list[ShareLink]


class PublicMedia(ApiModel):
    """The rendered export file. Never the source media."""

    playback_url: str = Field(description="Presigned GET URL of the export file")
    mime: str = Field(description="video/mp4 or audio/mp4")
    duration_ms: Ms = Field(description="Duration of the export file (= the edited duration)")
    has_video: bool
    width: int | None = None
    height: int | None = None


class PublicWord(ApiModel):
    """A kept word in EDITED time (milliseconds into the export file). No index, by design."""

    text: str
    start_ms: Ms
    end_ms: Ms


class PublicShare(ApiModel):
    """What an anonymous viewer gets: only the rendered export and the words it contains.

    `words` are the kept words only (cutline_core.captions.edited_words), in order, with
    times in edited time, so the page can highlight the transcript in sync with the
    file. The text of a cut word never appears here, nor in the captions file.
    """

    title: str
    revision: int
    language: str | None = Field(
        default=None,
        description="Transcript language (e.g. en) for the captions track; null if unknown",
    )
    media: PublicMedia
    captions_url: str | None = Field(
        default=None, description="Presigned GET URL of the WebVTT of the edit; null if it has no words"
    )
    words: list[PublicWord]
    expires_at: datetime = Field(description="When the presigned URLs expire; refetch before then")
