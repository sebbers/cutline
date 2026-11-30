from __future__ import annotations

from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field

# JSON integers only: "12" and 12.0 are rejected rather than coerced.
StrictNonNegInt = Annotated[int, Field(strict=True, ge=0)]
StrictPosInt = Annotated[int, Field(strict=True, ge=1)]
Ms = Annotated[int, Field(strict=True, ge=0, description="Integer milliseconds")]


class ApiModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ErrorBody(ApiModel):
    code: str = Field(description="Stable machine-readable code, e.g. not_found, stale_revision")
    message: str


class ErrorResponse(ApiModel):
    """Body of every non-2xx response except FastAPI's 422 validation errors."""

    error: ErrorBody


class OkResponse(ApiModel):
    ok: bool = True
