# Cutline

A browser editor for audio and video where you edit the media by editing its
transcript. Upload a file, get a transcript with a timing for every word, delete
words, and the media cuts to match. Preview the edit, export it with captions, or
share a link that plays only the edited version.

Status: Phase 0 (foundation). Every API route exists and returns 501, the schema is
migrated, and the timeline function is complete in Python and TypeScript. See
[docs/SPEC.md](docs/SPEC.md) and [docs/ROADMAP.md](docs/ROADMAP.md).

**How it's built:** the code is written by coding agents and checked by reviewer
agents and tests. The user sets the scope and makes the product decisions.

## Run it locally

Needs Docker with the Compose plugin (`docker compose`), [uv](https://docs.astral.sh/uv/),
Node 23 with npm, and `python3` (used by the test time-limit wrapper).

```sh
make install      # uv sync + npm ci
make up           # Postgres 17 on :5435, MinIO S3 on :9010 (console :9011), bucket cutline-media
make migrate      # alembic upgrade head
make test         # Python + web tests, each under a hard time limit
make lint         # ruff, mypy --strict, tsc, eslint
make dev-api      # api on :8000
make dev-web      # web on :5173 (proxies /v1 to the api)
make down
```

`make contract` regenerates `contracts/openapi.json` and `contracts/ts/api.d.ts` from
the Pydantic models; tests fail if either is stale. Settings come from `CUTLINE_*`
environment variables (see `core/cutline_core/settings.py`); the defaults match
`docker-compose.yml`. The upstream `minio/minio` images are no longer published, so
compose uses a community build of the same MinIO server, pinned to one release.

## Layout

```
core/       cutline_core: settings, asyncpg pool, Pydantic models, SQL query modules, timeline.py
api/        cutline_api: FastAPI app, routes/<area>.py, Alembic migrations (plain SQL)
worker/     cutline_worker: job runner (probe, transcribe, peaks, export)
web/        Vite + React + TypeScript (strict); src/timeline/timeline.ts
contracts/  openapi.json, ts/api.d.ts (generated), fixtures/timeline/*.json (shared C3 fixtures)
docs/       SPEC, ROADMAP, timeline.md (the timeline algorithm)
scripts/    run_with_timeout.py (wall-clock limit that kills the process group)
```
