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

## End-to-end tests

`make e2e` runs the browser tests in `web/e2e/` with Playwright in Google Chrome
(`channel: "chrome"`: the installed Chrome, no browser download). They are slower than
`make test`, so `make test` leaves them out; CI runs them as their own `e2e` job.

What they cover:
- **audio**: sign in through the emailed link, create a project, upload the speech clip,
  watch processing reach ready, check the waveform is drawn, cut a word (click, Delete),
  the filler and pause shortcuts, autosave and reload, muted playback (the playhead and
  the highlighted word move), an m4a + VTT export (downloads, content types, the cut word
  absent from the captions), a share link opened with no cookies (only the kept words,
  the export plays, no request to an authenticated `/v1` route or to the source media),
  and revoking it.
- **video**: an mp4 made by the global setup (ffmpeg testsrc2 plus the speech clip),
  exported as mp4 at 9:16 with burned-in captions, then checked with ffprobe (size,
  duration against the edit).
- **player harness**: `/__dev/player` with the measure signal, presets "mixed" and "many
  short" at 1x: "Cut audio heard: none" and enough crossfades.
- **access**: another user gets "Project not found"; an unknown share token gets the
  not-found page.

What it needs: `make install` (which installs `@playwright/test`), Google Chrome, ffmpeg
and ffprobe, Postgres on :5435 and MinIO on :9010 (`make up`). `make e2e` first creates
the database `cutline_e2e` and the bucket `cutline-e2e` if they are missing
(`scripts/e2e_prepare.py`); the faster-whisper `tiny.en` model is downloaded on the first
run (about 75 MB, into `~/.cache/huggingface`). The browser uploads to and plays from
MinIO, so MinIO's CORS must allow the E2E web origin. `make up` sets that; on a MinIO you
started yourself, keep the existing origins and add port 5180:

```sh
docker exec <minio container> mc admin config get local api   # read cors_allow_origin first
docker exec <minio container> mc admin config set local api \
  cors_allow_origin=http://localhost:5173,http://127.0.0.1:5173,http://localhost:5180,http://127.0.0.1:5180
```

Playwright starts its own stack (see `web/e2e/playwright.config.ts`), so it runs next to
`make dev-api` / `make dev-web` without touching them:

| | port | notes |
|---|---|---|
| api | 8100 | migrates `cutline_e2e` first; email backend `outbox` (below) |
| worker | none | `CUTLINE_WHISPER_MODEL=tiny.en`, bucket `cutline-e2e` |
| web (Vite) | 5180 | `web/e2e/vite.config.ts`: proxies `/v1` to :8100 |

Sign-in uses `CUTLINE_EMAIL_BACKEND=outbox`: the api writes each magic link as a JSON file
into `web/e2e/.tmp/outbox/`, and the tests read the newest one for their address. Like
`log`, the api refuses it in prod or with a public URL that isn't localhost. Every test
signs in its own `@example.com` user.

Debugging (from `web/`):

```sh
npm run e2e -- audio.spec.ts               # one file (any Playwright CLI flag works)
npm run e2e -- --headed                    # watch it in a Chrome window
npm run e2e -- --debug -g "unknown share"  # the Playwright inspector, step by step
npx playwright show-trace e2e/.tmp/test-results/<test>/trace.zip
npx playwright show-report e2e/.tmp/report
```

A failing test keeps its trace, video and screenshot in `web/e2e/.tmp/test-results/`
(CI uploads them with the HTML report as the `playwright-report` artifact). Server logs
from the api and the worker are printed with `[api]` and `[worker]` prefixes.

## Layout

```
core/       cutline_core: settings, asyncpg pool, Pydantic models, SQL query modules, timeline.py
api/        cutline_api: FastAPI app, routes/<area>.py, Alembic migrations (plain SQL)
worker/     cutline_worker: job runner (probe, transcribe, peaks, export)
web/        Vite + React + TypeScript (strict); src/timeline/timeline.ts; e2e/ (Playwright)
contracts/  openapi.json, ts/api.d.ts (generated), fixtures/timeline/*.json (shared C3 fixtures)
docs/       SPEC, ROADMAP, timeline.md (the timeline algorithm)
scripts/    run_with_timeout.py (wall-clock limit that kills the process group), e2e_prepare.py
```
