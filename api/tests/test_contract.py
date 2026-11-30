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


# Routes still stubbed (Phase 3). Only these document 501; implemented routes must not.
STUBBED_PREFIXES = ("/v1/exports", "/v1/share-links", "/v1/public/share")
STUBBED_SUFFIXES = ("/exports", "/share-links")


def _stubbed(path: str) -> bool:
    return path.startswith(STUBBED_PREFIXES) or path.endswith(STUBBED_SUFFIXES)


def test_every_v1_route_documents_its_success_body() -> None:
    for method, path, op in _ops():
        if not path.startswith("/v1/"):
            continue
        responses = op["responses"]
        if _stubbed(path):
            assert "501" in responses, f"{method} {path} is a stub but does not document 501"
        else:
            assert "501" not in responses, f"{method} {path} is implemented but still documents 501"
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


# Error statuses the API answers with its own envelope. 422 is FastAPI's request
# validation body (HTTPValidationError), which the contract types separately.
ENVELOPE_STATUSES = {"400", "401", "404", "409", "413", "415", "429", "501", "503"}
ERROR_MODELS = {"#/components/schemas/ErrorResponse", "#/components/schemas/EditConflictResponse"}


def test_every_error_response_has_a_typed_body() -> None:
    for method, path, op in _ops():
        if not path.startswith("/v1/"):
            continue  # /healthz answers 503 with its own Health body
        for code, resp in op["responses"].items():
            if code not in ENVELOPE_STATUSES:
                continue
            refs = {c.get("schema", {}).get("$ref") for c in resp.get("content", {}).values()}
            assert refs & ERROR_MODELS, f"{method} {path} {code} has no ErrorResponse body"
        if "422" in op["responses"]:
            ref = op["responses"]["422"]["content"]["application/json"]["schema"]["$ref"]
            assert ref.endswith("/HTTPValidationError"), f"{method} {path} 422"


def test_every_operation_with_a_body_documents_413() -> None:
    for method, path, op in _ops():
        if "requestBody" in op:
            assert "413" in op["responses"], f"{method} {path} can be refused by BodySizeLimit"
