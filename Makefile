# Cutline developer commands. Run `make help` for the list.
#
# Every test command runs under scripts/run_with_timeout.py, a hard wall-clock limit
# that kills the whole process group (macOS ships neither `timeout` nor `gtimeout`).
# pytest-timeout and vitest's testTimeout limit each test on top of that.

SHELL := /bin/sh
.DEFAULT_GOAL := help

UV      ?= uv
NPM     ?= npm
PYTHON  ?= python3
# `docker compose` (the plugin) if present, else the standalone `docker-compose`.
COMPOSE ?= $(shell docker compose version >/dev/null 2>&1 && echo "docker compose" || \
             (command -v docker-compose >/dev/null 2>&1 && echo docker-compose) || echo "docker compose")

LIMIT := $(PYTHON) $(CURDIR)/scripts/run_with_timeout.py
PY_TEST_LIMIT  ?= 600
WEB_TEST_LIMIT ?= 300
LINT_LIMIT     ?= 600
E2E_LIMIT      ?= 1200

ALEMBIC := $(UV) run alembic -c api/alembic.ini

.PHONY: help install up down migrate downgrade test test-py test-e2e test-web e2e contract contract-check lint fmt dev-api dev-web worker

help: ## Show this help
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-15s %s\n", $$1, $$2}'

install: ## Install Python (uv) and web (npm) dependencies
	$(UV) sync --frozen
	cd web && $(NPM) ci

up: ## Start Postgres (5435) and MinIO (9010/9011) and wait until healthy
	$(COMPOSE) up -d --wait postgres minio
	$(COMPOSE) run --rm createbucket

down: ## Stop the local services (data volumes are kept; add -v by hand to wipe)
	$(COMPOSE) down

migrate: ## Apply all migrations
	$(ALEMBIC) upgrade head

downgrade: ## Roll back every migration
	$(ALEMBIC) downgrade base

test: test-py test-web ## Run all Python and web tests

test-py: ## Python tests, including the backend e2e flow (needs `make up`)
	$(LIMIT) $(PY_TEST_LIMIT) -- $(UV) run pytest

test-e2e: ## Only the backend end-to-end flow (tests/e2e; also part of test-py)
	$(LIMIT) 300 -- $(UV) run pytest tests/e2e

test-web: ## Web tests (vitest)
	cd web && $(LIMIT) $(WEB_TEST_LIMIT) -- $(NPM) test

e2e: ## Browser end-to-end tests (Playwright, real stack on 8100/5180; slow, so not in `make test`)
	$(LIMIT) 60 -- $(UV) run python scripts/e2e_prepare.py
	cd web && $(LIMIT) $(E2E_LIMIT) -- $(NPM) run -s e2e

contract: ## Regenerate contracts/openapi.json and contracts/ts/api.d.ts
	$(UV) run python -m cutline_api.openapi_export
	cd web && $(NPM) run -s contract:types

contract-check: ## Fail if contracts/ is stale
	$(LIMIT) 120 -- $(UV) run pytest api/tests/test_contract.py -q
	cd web && $(LIMIT) 120 -- $(NPM) test -- src/api/contract.test.ts

lint: ## ruff, ruff format --check, mypy --strict, tsc and eslint
	$(LIMIT) $(LINT_LIMIT) -- $(UV) run ruff check .
	$(LIMIT) $(LINT_LIMIT) -- $(UV) run ruff format --check .
	$(LIMIT) $(LINT_LIMIT) -- $(UV) run mypy
	cd web && $(LIMIT) $(LINT_LIMIT) -- $(NPM) run -s lint

fmt: ## Apply ruff formatting and fixes
	$(UV) run ruff format .
	$(UV) run ruff check --fix .

dev-api: ## Run the api on :8000 with reload
	$(UV) run uvicorn cutline_api.app:app --reload --port 8000

dev-web: ## Run the Vite dev server on :5173
	cd web && $(NPM) run dev

worker: ## Run the worker once (Phase 0: connects and exits)
	$(UV) run python -m cutline_worker
