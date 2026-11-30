"""The FastAPI application. `uvicorn cutline_api.app:app` serves it."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI
from fastapi.routing import APIRoute

from cutline_api.deps import BodySizeLimit
from cutline_api.errors import BODY_TOO_LARGE, install_error_handlers
from cutline_api.events_hub import EventsHub
from cutline_api.routes import auth, edits, events, exports, health, media, projects, share
from cutline_core.db import create_pool
from cutline_core.settings import Settings, get_settings

API_VERSION = "0.1.0"


def create_app(settings: Settings | None = None) -> FastAPI:
    s = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.pool = await create_pool(s)
        app.state.events_hub = EventsHub(s.database_url)
        await app.state.events_hub.start()
        try:
            yield
        finally:
            await app.state.events_hub.stop()
            await app.state.pool.close()

    app = FastAPI(
        title="Cutline API",
        version=API_VERSION,
        summary="Edit audio and video by editing the transcript.",
        lifespan=lifespan,
        # operationId = the handler name (unique across routers), so generated client
        # types read operations["get_edit"] rather than a path-derived name.
        generate_unique_id_function=_operation_id,
    )
    install_error_handlers(app)
    # Uploads go browser -> bucket, so no api request needs a large body.
    app.add_middleware(BodySizeLimit, max_bytes=s.max_request_body_bytes)
    for module in (health, auth, projects, media, edits, events, exports, share):
        app.include_router(module.router)

    def openapi() -> dict[str, Any]:
        if app.openapi_schema is None:
            schema = FastAPI.openapi(app)
            _fix_event_stream_schema(schema)
            _document_body_size_limit(schema)
            app.openapi_schema = schema
        return app.openapi_schema

    app.openapi = openapi  # type: ignore[method-assign]
    return app


def _operation_id(route: APIRoute) -> str:
    return route.name


def _document_body_size_limit(schema: dict[str, Any]) -> None:
    """Every operation with a request body can get BodySizeLimit's 413 (an ErrorResponse)."""
    ref = {"$ref": "#/components/schemas/ErrorResponse"}
    for path in schema.get("paths", {}).values():
        for op in path.values():
            if "requestBody" in op and "413" not in op["responses"]:
                op["responses"]["413"] = {
                    "description": BODY_TOO_LARGE[413]["description"],
                    "content": {"application/json": {"schema": ref}},
                }


def _fix_event_stream_schema(schema: dict[str, Any]) -> None:
    """FastAPI types a streaming body as `string` next to the model ref; keep only the ref."""
    for path in schema.get("paths", {}).values():
        for op in path.values():
            for resp in op.get("responses", {}).values():
                body = resp.get("content", {}).get("text/event-stream", {}).get("schema")
                if isinstance(body, dict) and "$ref" in body:
                    body.pop("type", None)


app = create_app()
