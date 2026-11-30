"""Every v1 route exists, and the routes still stubbed answer 501 in the error envelope.

The table below must list every route the app serves (the first test enforces that),
so adding a route without a test fails. Routes in STUBBED (exports and share links,
Phase 3) must answer 501; the implemented routes have real tests elsewhere
(test_a_api.py, test_b_events.py and the e2e flow).

`current_user` is overridden with a fixed user and `get_pool` with a dummy, so the
stubs are reached without a database or a session.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from cutline_api.app import create_app
from cutline_api.deps import get_pool
from cutline_api.routes.auth import current_user
from cutline_core.models import User

U = str(uuid4())
TOKEN = "t" * 32

# (method, path template, concrete path, JSON body or None)
ROUTES: list[tuple[str, str, str, dict[str, Any] | None]] = [
    ("POST", "/v1/auth/magic-link", "/v1/auth/magic-link", {"email": "a@example.com"}),
    ("POST", "/v1/auth/verify", "/v1/auth/verify", {"token": TOKEN}),
    ("POST", "/v1/auth/logout", "/v1/auth/logout", None),
    ("GET", "/v1/auth/me", "/v1/auth/me", None),
    ("GET", "/v1/projects", "/v1/projects", None),
    ("POST", "/v1/projects", "/v1/projects", {"title": "Episode 1"}),
    ("GET", "/v1/projects/{project_id}", f"/v1/projects/{U}", None),
    ("PATCH", "/v1/projects/{project_id}", f"/v1/projects/{U}", {"title": "Renamed"}),
    ("DELETE", "/v1/projects/{project_id}", f"/v1/projects/{U}", None),
    (
        "POST",
        "/v1/projects/{project_id}/media",
        f"/v1/projects/{U}/media",
        {"filename": "talk.mp4", "size_bytes": 1000, "mime": "video/mp4"},
    ),
    ("POST", "/v1/media/{media_id}/upload/parts", f"/v1/media/{U}/upload/parts", {"part_numbers": [1, 2]}),
    (
        "POST",
        "/v1/media/{media_id}/upload/complete",
        f"/v1/media/{U}/upload/complete",
        {"parts": [{"part_number": 1, "etag": "abc"}]},
    ),
    ("GET", "/v1/media/{media_id}", f"/v1/media/{U}", None),
    ("DELETE", "/v1/media/{media_id}/upload", f"/v1/media/{U}/upload", None),
    ("GET", "/v1/media/{media_id}/transcript", f"/v1/media/{U}/transcript", None),
    ("GET", "/v1/projects/{project_id}/edit", f"/v1/projects/{U}/edit", None),
    (
        "PUT",
        "/v1/projects/{project_id}/edit",
        f"/v1/projects/{U}/edit",
        {
            "base_revision": 0,
            "base_transcript_version": 1,
            "cuts": [
                {"kind": "words", "start_word": 2, "end_word": 5},
                {"kind": "pause", "gap": 7, "start_ms": 3000, "end_ms": 3600},
            ],
        },
    ),
    ("GET", "/v1/jobs/{job_id}", f"/v1/jobs/{U}", None),
    ("GET", "/v1/events", "/v1/events", None),
    (
        "POST",
        "/v1/projects/{project_id}/exports",
        f"/v1/projects/{U}/exports",
        {"revision": 1, "format": "mp4", "captions": "vtt", "aspect": "9:16"},
    ),
    ("GET", "/v1/exports/{export_id}", f"/v1/exports/{U}", None),
    ("GET", "/v1/exports/{export_id}/download", f"/v1/exports/{U}/download", None),
    ("POST", "/v1/projects/{project_id}/share-links", f"/v1/projects/{U}/share-links", {"export_id": U}),
    ("GET", "/v1/projects/{project_id}/share-links", f"/v1/projects/{U}/share-links", None),
    ("POST", "/v1/share-links/{share_link_id}/revoke", f"/v1/share-links/{U}/revoke", None),
    ("GET", "/v1/public/share/{token}", f"/v1/public/share/{TOKEN}", None),
]

# Routes that are part of the contract but not built yet (Phase 3: exports and share).
STUBBED: set[tuple[str, str]] = {
    ("POST", "/v1/projects/{project_id}/exports"),
    ("GET", "/v1/exports/{export_id}"),
    ("GET", "/v1/exports/{export_id}/download"),
    ("POST", "/v1/projects/{project_id}/share-links"),
    ("GET", "/v1/projects/{project_id}/share-links"),
    ("POST", "/v1/share-links/{share_link_id}/revoke"),
    ("GET", "/v1/public/share/{token}"),
}
STUB_ROUTES = [r for r in ROUTES if (r[0], r[1]) in STUBBED]

FIXED_USER = User(id=uuid4(), email="stub@example.com", created_at=datetime(2026, 1, 1, tzinfo=UTC))


class _NoPool:
    """Stands in for the asyncpg pool. A stub that touched it would fail loudly."""

    def __getattr__(self, name: str) -> Any:
        raise AssertionError(f"a stub used the database pool ({name})")


app = create_app()
app.dependency_overrides[current_user] = lambda: FIXED_USER
app.dependency_overrides[get_pool] = lambda: _NoPool()
# No `with`: the lifespan (and so the database pool) is not started. Stubs need neither.
client = TestClient(app)


def test_table_covers_every_v1_route() -> None:
    served = {
        (method.upper(), path)
        for path, item in app.openapi()["paths"].items()
        if path.startswith("/v1/")
        for method in item
    }
    assert served == {(m, t) for m, t, _, _ in ROUTES}
    assert {(m, t) for m, t, _, _ in STUB_ROUTES} == STUBBED


@pytest.mark.parametrize(
    ("method", "template", "path", "body"), STUB_ROUTES, ids=[f"{r[0]} {r[1]}" for r in STUB_ROUTES]
)
def test_stub_returns_501(method: str, template: str, path: str, body: dict[str, Any] | None) -> None:
    del template
    resp = client.request(method, path, json=body)
    assert resp.status_code == 501, resp.text
    assert resp.json() == {
        "error": {
            "code": "not_implemented",
            "message": "This endpoint is part of the contract but not built yet",
        }
    }


def test_invalid_body_is_422_not_501() -> None:
    # Validation runs before the handler, so a bad body never reaches a stub or the pool.
    resp = client.post("/v1/auth/magic-link", json={"email": "not-an-email"})
    assert resp.status_code == 422


def test_unknown_route_uses_error_envelope() -> None:
    resp = client.get("/v1/nope")
    assert resp.status_code == 404
    assert resp.json()["error"]["code"] == "not_found"
