"""Projects CRUD. Owned by Track A (API core)."""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Query, Response, status

from cutline_api.errors import AUTHED, NOT_IMPLEMENTED, OWNED, not_implemented
from cutline_api.routes.auth import CurrentUser
from cutline_core.models import Project, ProjectCreate, ProjectList, ProjectUpdate

router = APIRouter(prefix="/v1/projects", tags=["projects"], responses=NOT_IMPLEMENTED)


@router.get("", summary="List the user's projects, newest first", responses=AUTHED)
async def list_projects(
    user: CurrentUser,
    cursor: Annotated[str | None, Query(max_length=200)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> ProjectList:
    del user, cursor, limit
    not_implemented()


@router.post("", status_code=status.HTTP_201_CREATED, summary="Create a project", responses=AUTHED)
async def create_project(user: CurrentUser, body: ProjectCreate) -> Project:
    del user, body
    not_implemented()


@router.get("/{project_id}", summary="Get a project", responses=OWNED)
async def get_project(user: CurrentUser, project_id: UUID) -> Project:
    del user, project_id
    not_implemented()


@router.patch("/{project_id}", summary="Rename a project", responses=OWNED)
async def update_project(user: CurrentUser, project_id: UUID, body: ProjectUpdate) -> Project:
    del user, project_id, body
    not_implemented()


@router.delete(
    "/{project_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="Delete a project and everything in it",
    responses=OWNED,
)
async def delete_project(user: CurrentUser, project_id: UUID) -> None:
    del user, project_id
    not_implemented()
