# Roadmap

Built by coding agents in phases, following the agent-workflow rules (~/dev/agent-workflow). The foundation goes first, alone. After that, tracks that don't share files run in parallel, one worktree each, with a read-only reviewer after every round.

## Phase 0: Foundation (one agent, alone)
- Monorepo layout, docker-compose (Postgres 17, MinIO), Makefile, CI (GitHub Actions).
- `contracts/`: the OpenAPI schema for every v1 route, codegen for TS and Pydantic, and the timeline fixtures (C3).
- SQL migrations for the full data model.
- The pure timeline function in TS and Python, and the C3 test running both against the fixtures.
- Exit: `make test` is green, and `docker compose up` brings everything up empty.

## Phase 1: Parallel tracks
| Track | Owns | Delivers |
|---|---|---|
| A. API core | `api/src/{auth,projects,media,edits}` | Magic-link auth, projects CRUD, presigned multipart upload, edit save with revision check (C6), ownership checks on every route (C8) |
| B. Job queue | `api/src/jobs`, `worker/cutline_worker/queue.py` | Leases, heartbeats, retries, dead letter, NOTIFY to SSE (C1, C2, C10) |
| C. Worker media | `worker/cutline_worker/{probe,peaks,transcribe}` | ffprobe checks (C7), peaks file, chunked faster-whisper with word timestamps |
| D. Web shell | `web/src/{app,auth,projects,upload}` | Sign-in, project list, upload with progress, live status over SSE |

## Phase 2: The editor
| Track | Owns | Delivers |
|---|---|---|
| E. Transcript view | `web/src/editor/transcript` | Virtualized word list, selection, delete, undo/redo, filler and pause shortcuts, follows playback |
| F. Player | `web/src/editor/player` | Media element plus Web Audio scheduling for seamless cut playback (C9), mapping between source and edited time |
| G. Waveform | `web/src/editor/waveform` | Canvas peaks with zoom and scroll, cut regions shaded, click to seek, drag to select |

## Phase 3: Export and share
| Track | Owns | Delivers |
|---|---|---|
| H. Export worker | `worker/cutline_worker/export` | ffmpeg render of the kept ranges, re-timed VTT/SRT, burn-in, 9:16 crop (C4, C5) |
| I. Export and share UI and API | `api/src/{exports,share}`, `web/src/{export,share}` | Export dialog, download, share page that only plays the edit |
| J. E2E | `e2e/` | Playwright: upload → transcribe → cut → preview → export → share, on a 20 s fixture clip |

## Phase 4: Agents (core project 2)
- `mcp/`: an MCP server with tools `get_transcript`, `find_filler_words`, `find_pauses`, `cut_words`, `cut_range`, `undo`, `get_timeline`, `export`. It goes through the same API and revision checks.
- `evals/`: at least 20 cases (e.g. "remove every filler word but keep 'like' when it's a verb", "cut this clip to under 60 s and keep the punchline"), each with a checker that scores the resulting edit.

## Phase 5: Deploy
- Fly apps, Tigris bucket, secrets, the demo-account limits, and a README with a live link and a design write-up.
