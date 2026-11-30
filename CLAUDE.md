# Cutline

Read `docs/SPEC.md` (what to build) and `docs/ROADMAP.md` (phases and file ownership).

Agents write all of the code here. Hold it to the spec's correctness requirements (C1–C10): each one has a test, and concurrency tests use real parallel workers against real Postgres.

## Never

- Read, open, search or copy from any other project on this machine (see `CLAUDE.local.md` for the specific list). Everything here is written from scratch.
- Change a file another track owns (see ROADMAP).
- Put SQL in route handlers. Queries live in `core/cutline_core/queries/`.
- Use an ORM. Queries are plain SQL through asyncpg.
- Edit `contracts/` by hand. Change the Pydantic models, then run `make contract`.
- Store a modified copy of the transcript as the edit. Edits are cuts over word indices.
- Compute timeline math anywhere except the shared timeline modules.
- Run a test without a time limit.

## Honesty

The README and docs say the code was written by coding agents and checked by reviewer agents and tests, with the user setting scope and making the product decisions. Never say the user hand-wrote it.
