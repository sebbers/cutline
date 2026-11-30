"""contracts/openapi.json must match the app. If this fails, run `make contract`."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from cutline_api.openapi_export import DEFAULT_OUTPUT, openapi_document, render

CONTRACT = Path(DEFAULT_OUTPUT)


def test_openapi_json_is_fresh() -> None:
    assert CONTRACT.exists(), "contracts/openapi.json is missing: run `make contract`"
    assert CONTRACT.read_text() == render(), "contracts/openapi.json is stale: run `make contract`"


def _ops() -> list[tuple[str, str, dict[str, Any]]]:
    doc = openapi_document()
    return [(m, p, op) for p, item in doc["paths"].items() for m, op in item.items()]


def test_every_v1_route_documents_its_success_body_and_the_stub() -> None:
    for method, path, op in _ops():
        if not path.startswith("/v1/"):
            continue
        responses = op["responses"]
        assert "501" in responses, f"{method} {path} does not document 501"
        success = [code for code in responses if code.startswith("2")]
        assert len(success) == 1, f"{method} {path}: {success}"
        if success[0] == "204":
            continue
        content = responses[success[0]].get("content", {})
        schemas = [c.get("schema", {}) for c in content.values()]
        assert any("$ref" in s for s in schemas), f"{method} {path} has no response model"


def test_contract_is_valid_json_with_stable_formatting() -> None:
    text = CONTRACT.read_text()
    assert json.loads(text) == openapi_document()
    assert text.endswith("}\n")
