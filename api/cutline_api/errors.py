"""One error envelope for the whole API: {"error": {"code", "message"}}.

FastAPI's own 422 validation body is the only exception.
"""

from __future__ import annotations

from typing import Any, NoReturn

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from cutline_core.models import ErrorBody, ErrorResponse


class ApiError(Exception):
    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def not_implemented() -> NoReturn:
    """Every Phase 0 stub ends here. The owning track replaces the handler body."""
    raise ApiError(501, "not_implemented", "This endpoint is part of the contract but not built yet")


def error_json(status_code: int, code: str, message: str) -> JSONResponse:
    body = ErrorResponse(error=ErrorBody(code=code, message=message))
    return JSONResponse(status_code=status_code, content=body.model_dump(mode="json"))


async def _api_error(_: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, ApiError)
    return error_json(exc.status_code, exc.code, exc.message)


async def _http_error(_: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, StarletteHTTPException)
    code = {401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed"}.get(
        exc.status_code, "http_error"
    )
    return error_json(exc.status_code, code, str(exc.detail))


def install_error_handlers(app: FastAPI) -> None:
    app.add_exception_handler(ApiError, _api_error)
    app.add_exception_handler(StarletteHTTPException, _http_error)


def _error(description: str) -> dict[str, Any]:
    return {"model": ErrorResponse, "description": description}


# OpenAPI response docs shared by the routers.
NOT_IMPLEMENTED: dict[int | str, dict[str, Any]] = {501: _error("Not implemented yet (Phase 0 stub)")}
AUTHED: dict[int | str, dict[str, Any]] = {401: _error("No valid session cookie")}
OWNED: dict[int | str, dict[str, Any]] = {
    **AUTHED,
    404: _error("Not found, or not owned by the current user (C8)"),
}
NOT_FOUND: dict[int | str, dict[str, Any]] = {404: _error("Not found")}
# What cutline_api.deps.db_error_guard answers when a concurrent change won a lock race.
CONFLICT_RETRY: dict[int | str, dict[str, Any]] = {
    409: _error("A concurrent change got there first; try again")
}
# BodySizeLimit's answer; app.py adds it to every operation that takes a request body.
BODY_TOO_LARGE: dict[int | str, dict[str, Any]] = {413: _error("The request body is too large")}
