from __future__ import annotations

from typing import Annotated, Literal

from pydantic import Field, RootModel

from cutline_core.models.common import ApiModel
from cutline_core.models.exports import Export
from cutline_core.models.jobs import Job
from cutline_core.models.media import Media


class JobEvent(ApiModel):
    type: Literal["job"]
    job: Job


class MediaEvent(ApiModel):
    type: Literal["media"]
    media: Media


class ExportEvent(ApiModel):
    type: Literal["export"]
    export: Export


class ServerEvent(RootModel[Annotated[JobEvent | MediaEvent | ExportEvent, Field(discriminator="type")]]):
    """One SSE message: `event: <type>` then `data: <this JSON>`."""
