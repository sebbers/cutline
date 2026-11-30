"""Projects CRUD. Owned by Track A (API core).

A project owned by someone else answers 404, exactly like one that doesn't exist (C8).
"""

from __future__ import annotations

import base64
import binascii
import logging
from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Query, Response, status

from cutline_api.deps import DbErrorGuard, Pool, StorageDep
from cutline_api.errors import AUTHED, CONFLICT_RETRY, OWNED, ApiError, _error
from cutline_api.routes.auth import CurrentUser
from cutline_core.models import Project, ProjectCreate, ProjectList, ProjectUpdate
from cutline_core.queries import projects as projects_q
from cutline_core.queries.projects import PageKey

log = logging.getLogger("cutline.api.projects")

router = APIRouter(prefix="/v1/projects", tags=["projects"], dependencies=[DbErrorGuard])


def project_not_found() -> ApiError:
    return ApiError(404, "not_found", "Project not found")


def encode_cursor(key: PageKey) -> str:
    raw = f"{key.created_at.isoformat()}|{key.id}".encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str) -> PageKey:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode()
        created, ident = raw.split("|", 1)
        key = PageKey(created_at=datetime.fromisoformat(created), id=UUID(ident))
    except (binascii.Error, UnicodeDecodeError, ValueError) as exc:
        raise ApiError(400, "invalid_cursor", "The cursor is not one this API returned") from exc
    if key.created_at.tzinfo is None:
        raise ApiError(400, "invalid_cursor", "The cursor is not one this API returned")
    return key


@router.get(
    "",
    summary="List the user's projects, newest first",
    responses={**AUTHED, 400: _error("The cursor is malformed")},
)
async def list_projects(
    user: CurrentUser,
    pool: Pool,
    cursor: Annotated[str | None, Query(max_length=200)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> ProjectList:
    after = decode_cursor(cursor) if cursor else None
    items, nxt = await projects_q.list_projects(pool, owner_id=user.id, after=after, limit=limit)
    return ProjectList(items=items, next_cursor=encode_cursor(nxt) if nxt else None)


@router.post("", status_code=status.HTTP_201_CREATED, summary="Create a project", responses=AUTHED)
async def create_project(user: CurrentUser, body: ProjectCreate, pool: Pool) -> Project:
    return await projects_q.create_project(pool, owner_id=user.id, title=body.title)


@router.get("/{project_id}", summary="Get a project", responses=OWNED)
async def get_project(user: CurrentUser, project_id: UUID, pool: Pool) -> Project:
    project = await projects_q.get_project(pool, owner_id=user.id, project_id=project_id)
    if project is None:
        raise project_not_found()
    return project


@router.patch("/{project_id}", summary="Rename a project", responses={**OWNED, **CONFLICT_RETRY})
async def update_project(user: CurrentUser, project_id: UUID, body: ProjectUpdate, pool: Pool) -> Project:
    async with pool.acquire() as conn:
        if body.title is None:
            project = await projects_q.get_project(conn, owner_id=user.id, project_id=project_id)
        else:
            project = await projects_q.rename_project(
                conn, owner_id=user.id, project_id=project_id, title=body.title
            )
    if project is None:
        raise project_not_found()
    return project


@router.delete(
    "/{project_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="Delete a project and everything in it",
    description="Deletes the rows, then (best effort) the stored media, peaks and exports.",
    responses={**OWNED, **CONFLICT_RETRY},
)
async def delete_project(user: CurrentUser, project_id: UUID, pool: Pool, storage: StorageDep) -> None:
    async with pool.acquire() as conn:
        deleted = await projects_q.delete_project(conn, owner_id=user.id, project_id=project_id)
    if deleted is None:
        raise project_not_found()
    # The rows are gone either way; a leftover object is only wasted space.
    for key, upload_id in deleted.open_uploads:
        try:
            await storage.abort_multipart_upload(key, upload_id=upload_id)
        except Exception:
            log.exception("could not abort upload %s for %s", upload_id, key)
    for key in deleted.object_keys:
        try:
            await storage.delete(key)
        except Exception:
            log.exception("could not delete %s", key)
