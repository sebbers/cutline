"""Every v1 route exists, takes a valid request, and answers 501 in the error envelope.

The table below must list every route the app serves (the first test enforces that),
so adding a route without a test fails. Owning tracks replace the 501 expectation for
their routes with real tests as they implement them.
"""

from __future__ import annotations

from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from cutline_api.app import create_app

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
    ("POST", "/v1/projects/{project_id}/share-links", f"/v1/projects/{U}/share-links", {"revision": 1}),
    ("GET", "/v1/projects/{project_id}/share-links", f"/v1/projects/{U}/share-links", None),
    ("POST", "/v1/share-links/{share_link_id}/revoke", f"/v1/share-links/{U}/revoke", None),
    ("GET", "/v1/public/share/{token}", f"/v1/public/share/{TOKEN}", None),
]

app = create_app()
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


@pytest.mark.parametrize(
    ("method", "template", "path", "body"), ROUTES, ids=[f"{r[0]} {r[1]}" for r in ROUTES]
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
    # On an authed route the session check runs first (401, or 501 while stubbed),
    # so check validation on a public route.
    resp = client.post("/v1/auth/magic-link", json={"email": "not-an-email"})
    assert resp.status_code == 422


def test_unknown_route_uses_error_envelope() -> None:
    resp = client.get("/v1/nope")
    assert resp.status_code == 404
    assert resp.json()["error"]["code"] == "not_found"
