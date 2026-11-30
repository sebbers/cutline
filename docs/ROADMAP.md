# Roadmap

Built by coding agents in phases, following the agent-workflow rules ([agent-workflow](https://github.com/sebbers/agent-workflow)). The foundation goes first, alone. After that, tracks that don't share files run in parallel, one worktree each, with a read-only reviewer after every round.

## Phase 0: Foundation (one agent, alone)
- Monorepo layout, docker-compose (Postgres 17, MinIO), Makefile, CI (GitHub Actions).
- `core/`: the Pydantic request and response models for every v1 route, the asyncpg pool, and settings.
- `api/`: a FastAPI app with a stub for every v1 route (each returns 501), so the contract exists before any track starts.
- `contracts/`: `openapi.json` exported from the api, TS types generated from it (`make contract`), and the timeline fixtures (C3).
- Alembic migrations (plain SQL) for the full data model.
- The pure timeline function in TS and Python, and the C3 test running both against the fixtures.
- Exit: `make test` is green, and `docker compose up` brings everything up empty.

## Phase 1: Parallel tracks
| Track | Owns | Delivers |
|---|---|---|
| A. API core | `api/cutline_api/routes/{auth,projects,media,edits}.py`, `core/cutline_core/queries/{users,projects,media,edits}.py` | Magic-link auth, projects CRUD, presigned multipart upload, edit save with revision check (C6), ownership checks on every route (C8) |
| B. Job queue | `core/cutline_core/queue.py`, `api/cutline_api/routes/events.py`, `worker/cutline_worker/runner.py` | Leases, heartbeats, retries, dead letter, LISTEN/NOTIFY to SSE fan-out (C1, C2, C10) |
| C. Worker media | `worker/cutline_worker/{probe,peaks,transcribe}.py`, `core/cutline_core/media.py` | ffprobe checks (C7), peaks file, chunked faster-whisper with word timestamps |
| D. Web shell | `web/src/{app,auth,projects,upload}` | Sign-in, project list, upload with progress, live status over SSE |

## Phase 2: The editor
| Track | Owns | Delivers |
|---|---|---|
| E. Transcript view | `web/src/editor/transcript` | Virtualized word list, selection, delete, undo/redo, filler and pause shortcuts, follows playback |
| F. Player | `web/src/editor/player` | Media element plus Web Audio scheduling for seamless cut playback (C9), mapping between source and edited time |
| G. Waveform | `web/src/editor/waveform` | Canvas peaks with zoom and scroll, cut regions shaded, click to seek, drag to select |

## Phase 3: Export and share
The foundation (alone, first) fixed the contract: migration 0003, the export and share
models, the export job payload, the storage key layout (`core/cutline_core/storage_keys.py`)
and the caption helpers (`core/cutline_core/captions.py`). See
[export-and-share.md](export-and-share.md). Product decision: a share link plays only a
rendered export, never the source, and never shows a cut word.

| Track | Owns | Delivers |
|---|---|---|
| H. Export worker | `worker/cutline_worker/export.py`, `core/cutline_core/captions.py`, `core/cutline_core/queries/exports_worker.py` | The `export` job handler (heavy lane): ffmpeg render of the kept ranges, `edit.vtt` always, the VTT/SRT sidecar, burn-in, 16:9 / 9:16 crop, ready only when every file is written (C4, C5, C10) |
| I. Export and share UI and API | `api/cutline_api/routes/{exports,share}.py`, `core/cutline_core/queries/{exports,share}.py`, `web/src/{export,share}` | Export routes and dialog, download, share links for ready exports, the public share page that plays the export with a synced transcript (C8) |
| J. E2E | `web/e2e/` (next to the npm package that holds `@playwright/test`) | Playwright: upload → transcribe → cut → preview → export → share, on the 9 s speech fixture (and an mp4 made from it); `make e2e` |

## Phase 4: Agents (core project 2)
- `mcp/`: an MCP server with tools `get_transcript`, `find_filler_words`, `find_pauses`, `cut_words`, `cut_range`, `undo`, `get_timeline`, `export`. It goes through the same API and revision checks.
- `evals/`: at least 20 cases (e.g. "remove every filler word but keep 'like' when it's a verb", "cut this clip to under 60 s and keep the punchline"), each with a checker that scores the resulting edit.

## Phase 5: Deploy
- Fly apps, Tigris bucket, secrets, the demo-account limits, and a README with a live link and a design write-up.
- Bucket CORS: allow `GET` with the `Range` header from the app's origin (and expose `Content-Range`, `Content-Length`, `Accept-Ranges`). The editor's player loads media with `crossOrigin="anonymous"` to route it through Web Audio; without CORS it plays silence. The share page plays exports and their `edit.vtt` from the bucket too, so the same rule covers them. See web/src/editor/README.md, "Storage CORS".
- `CUTLINE_TRUST_PROXY=true` on the Fly api app: the api is behind Fly's proxy, so the per-IP rate limits (sign-in and the public share page) read the client address from `Fly-Client-IP`, not the socket (which would put every visitor in one bucket).
- The worker image's ffmpeg must be built with libass (burned-in captions) and zscale, and the image needs at least one font (e.g. DejaVu, `fonts-dejavu-core`), or burn-in exports fail.
