from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from cutline_api.app import create_app
from cutline_api.deps import get_pool


@pytest.mark.db
def test_healthz_ok_with_real_database() -> None:
    with TestClient(create_app()) as client:  # runs the lifespan: real asyncpg pool
        resp = client.get("/healthz")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok", "database": "ok"}


class _BrokenPool:
    async def fetchval(self, *_: Any) -> Any:
        raise ConnectionError("database is gone")


def test_healthz_503_when_database_fails() -> None:
    app = create_app()
    app.dependency_overrides[get_pool] = lambda: _BrokenPool()
    resp = TestClient(app).get("/healthz")
    assert resp.status_code == 503
    assert resp.json() == {"status": "degraded", "database": "unavailable"}
