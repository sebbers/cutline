"""Pydantic request/response models for every v1 route. contracts/ is generated from these."""

from cutline_core.models.auth import MagicLinkRequest, MagicLinkVerifyRequest, SessionResponse, User
from cutline_core.models.common import ErrorBody, ErrorResponse, OkResponse
from cutline_core.models.edits import Cut, Edit, EditConflictResponse, EditSaveRequest, PauseCut, WordCut
from cutline_core.models.events import ExportEvent, JobEvent, MediaEvent, ServerEvent
from cutline_core.models.exports import Export, ExportCreate, ExportDownload, ExportJobPayload, ExportList
from cutline_core.models.health import Health
from cutline_core.models.jobs import Job
from cutline_core.models.media import (
    CompletedPart,
    Media,
    PartUrl,
    PartUrlsRequest,
    PartUrlsResponse,
    Transcript,
    TranscriptWord,
    UploadCompleteRequest,
    UploadCompleteResponse,
    UploadInitRequest,
    UploadInitResponse,
)
from cutline_core.models.projects import Project, ProjectCreate, ProjectList, ProjectUpdate
from cutline_core.models.share import (
    PublicMedia,
    PublicShare,
    PublicWord,
    ShareLink,
    ShareLinkCreate,
    ShareLinkList,
)

__all__ = [
    "CompletedPart",
    "Cut",
    "Edit",
    "EditConflictResponse",
    "EditSaveRequest",
    "ErrorBody",
    "ErrorResponse",
    "Export",
    "ExportCreate",
    "ExportDownload",
    "ExportEvent",
    "ExportJobPayload",
    "ExportList",
    "Health",
    "Job",
    "JobEvent",
    "MagicLinkRequest",
    "MagicLinkVerifyRequest",
    "Media",
    "MediaEvent",
    "OkResponse",
    "PartUrl",
    "PartUrlsRequest",
    "PartUrlsResponse",
    "PauseCut",
    "Project",
    "ProjectCreate",
    "ProjectList",
    "ProjectUpdate",
    "PublicMedia",
    "PublicShare",
    "PublicWord",
    "ServerEvent",
    "SessionResponse",
    "ShareLink",
    "ShareLinkCreate",
    "ShareLinkList",
    "Transcript",
    "TranscriptWord",
    "UploadCompleteRequest",
    "UploadCompleteResponse",
    "UploadInitRequest",
    "UploadInitResponse",
    "User",
    "WordCut",
]
