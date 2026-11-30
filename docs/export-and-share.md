# Export and share (Phase 3)

The contract Tracks H and I build on. Like the rest of Cutline, it was written by coding
agents and checked by reviewer agents and tests; the user made the product decisions
(including the privacy rule below).

## Data flow

```
owner                          api (Track I)                     worker (Track H)
  │ POST /projects/{id}/exports    │                                  │
  │ {revision, format, captions,   │ INSERT exports (queued)          │
  │  aspect}  ───────────────────► │ enqueue job kind="export",       │
  │                                │  payload {"export_id": "<uuid>"} │
  │ ◄── 201 Export (queued)        │  dedupe_key "export:<uuid>"      │
  │                                │  (same transaction)              │
  │                                │                                  │ claim (heavy lane)
  │                                │                                  │ read exports row, edit, words, media
  │                                │                                  │ state = rendering
  │                                │                                  │ ffmpeg: kept ranges -> media.{mp4|m4a}
  │                                │                                  │ edit.vtt (always), captions.{vtt|srt}
  │                                │                                  │ upload every object
  │                                │                                  │ ONE UPDATE: keys + facts + ready
  │ ◄──── SSE ExportEvent ──────────────────────────────────────────── │ (+ queue.assert_held, complete)
  │ GET /exports/{id}/download ──► │ presign storage_key, captions_key│
  │ POST /projects/{id}/share-links│                                  │
  │ {export_id} ─────────────────► │ export ready and in this project?│
  │ ◄── 201 ShareLink {token, url} │ INSERT share_links               │
viewer                             │                                  │
  │ GET /v1/public/share/{token} ► │ not revoked? presign the export  │
  │ ◄── PublicShare                │ file + edit.vtt, kept words      │
```

1. **Create export.** The api checks ownership (C8), that the revision is saved and the
   media is ready, and that an mp4 is only asked of media with video (else 409). It
   inserts the `exports` row and enqueues the job in one transaction.
2. **Job.** Kind `export`, heavy lane (one at a time, next to transcribe). Payload is
   exactly `{"export_id": "<uuid>"}` (`ExportJobPayload` in
   `core/cutline_core/models/exports.py`); the worker reads everything else from the
   database. Enqueue with `dedupe_key=export_job_dedupe_key(export_id)`.
3. **Render.** The worker computes the timeline with `cutline_core.timeline` from the
   edit's cuts and the pinned transcript (`edits.transcript_id`), renders the kept
   ranges, and builds captions with `cutline_core.captions`
   (`edited_words` -> `build_cues` -> `to_webvtt` / `to_srt`).
4. **Ready.** Only after every object is uploaded does the worker set `storage_key`,
   `vtt_key`, `captions_key` (when asked), `duration_ms`, `size_bytes`, `width`/`height`
   (mp4) and `state = 'ready'` in one UPDATE. The `exports_ready_has_file` check refuses
   a ready row missing any of them (C10). Keys are deterministic, so a re-run overwrites
   the same objects (C2). A ready export never changes again.
5. **Share link.** Created for one export: it must be `ready` and belong to the link's
   project (the api returns 409 otherwise). The link's `revision` is the export's.
6. **Public page.** `GET /v1/public/share/{token}` needs no session. Unknown and revoked
   tokens are 404 (C8). It returns `PublicShare`.

Track I's choices on top of the above:

- **Reuse.** Creating an export identical to one that is `queued`, `rendering` or `ready`
  (same revision, format, captions and aspect) returns that export (still 201) and queues
  nothing. A `failed` one is not reused, so asking again retries. Concurrent identical
  requests are serialized by locking the edit revision row, so they yield one export.
- **List.** `GET /v1/projects/{id}/exports` returns the newest 100 exports (`ExportList`).
  `Export.job_id` names the render job, so the dialog can show its JobEvent progress.
- **Rate limit.** The public route allows 60 requests per minute per client IP, in process
  (like the sign-in limit), and answers 429 beyond that.
- **Saving first.** The export dialog flushes autosave, then exports the saved revision; a
  project that was never saved gets its uncut edit saved as revision 1.

## Privacy rule

A share link never lets a viewer fetch the uncut source or read a cut word.

- A link points at a **rendered export**, never at the source media or a bare revision.
  `share_links.export_id` is NOT NULL, with a composite foreign key
  `(export_id, project_id, revision) -> exports (id, project_id, revision)` ON DELETE
  CASCADE, so the database refuses a link to another project's export.
- `PublicShare` holds: `title`, `revision`, `media` (presigned URL of the export file,
  its mime, `duration_ms`, `has_video`, `width`, `height`), `captions_url` (presigned
  `edit.vtt`, or null when the edit has no words), `words` (the kept words in edited
  time, `{text, start_ms, end_ms}`, no index) and `expires_at` for the URLs.
- It never holds a source key or URL, peaks, cuts, kept ranges, source times or word
  indices (gaps in the indices would show where, and how many, words were cut).
- Which words are kept is decided **by the word cuts' indices**, not by the timeline: a
  cut zero-length word removes no audio, so only the index tells it was cut.
  `edited_words` does this; use it for both the share page and the captions.
- Revoking sets `revoked_at` and keeps the row.

## Storage keys

`core/cutline_core/storage_keys.py` is the only place these are formatted:

| key | helper | column |
|---|---|---|
| `exports/{project_id}/{export_id}/media.{mp4\|m4a}` | `export_media_key(p, e, fmt)` | `storage_key` |
| `exports/{project_id}/{export_id}/captions.{vtt\|srt}` | `export_captions_key(p, e, fmt)` | `captions_key` (only for `vtt`/`srt`) |
| `exports/{project_id}/{export_id}/edit.vtt` | `export_vtt_key(p, e)` | `vtt_key` (always) |

Content types: `EXPORT_MEDIA_CONTENT_TYPE` (`video/mp4`, `audio/mp4`) and
`CAPTIONS_CONTENT_TYPE`. `edit.vtt` is written for every export whatever the user chose;
`captions` decides only what is delivered (`vtt`/`srt` sidecar) or burned in
(`burn_in`, no sidecar). `project_exports_prefix(p)` covers a project's exports, for
cleanup.

## Columns (migration 0003)

`exports`: adds `width`, `height`, `size_bytes` (nullable until ready) and `vtt_key`.
A ready row has `storage_key`, `vtt_key`, `duration_ms`, `size_bytes`; `captions_key`
exactly when `captions` is `vtt` or `srt`; and `width`/`height` when the format is mp4.

`share_links`: adds `export_id` (above). Rows from before 0003 point at the newest ready
export of their revision or are deleted (there were none).

## Captions helpers (`core/cutline_core/captions.py`)

- `edited_words(words, timeline, cuts) -> list[EditedWord]`: the words not in a word cut,
  in order, timed `[source_to_edited(start), source_to_edited(end))`. A partially cut
  kept word (impossible when the timeline comes from the same cuts) is clipped to its
  kept part; one with no kept audio is dropped.
- `build_cues(words, *, max_chars=42, max_lines=2, max_duration_ms=6000, min_gap_ms=1000)
  -> list[Cue]`: breaks after a sentence end, at a silence of at least `min_gap_ms`, and
  before the line or duration limits would be exceeded. No empty cue, no overlap, all
  within the edit, only the given words (C5).
- `to_webvtt(cues)` (`HH:MM:SS.mmm`, `&`, `<`, `>` escaped) and `to_srt(cues)`
  (numbered from 1, `HH:MM:SS,mmm`, `<`/`>` become `‹`/`›`, since SRT has no escapes).

## Who owns what

| Track | Owns |
|---|---|
| H. Export worker | `worker/cutline_worker/export.py` (the handler, registered in `handlers.py` as `export`, plus a dead-letter hook that fails the export), `core/cutline_core/captions.py` (from now on), the render: kept ranges, 16:9 / 9:16 crop, burn-in, C4/C5/C10 tests. Writes `exports` rows through `core/cutline_core/queries/exports_worker.py` (new, H's; like `media_worker.py` for media). |
| I. Export and share API and UI | `api/cutline_api/routes/{exports,share}.py`, `core/cutline_core/queries/{exports,share}.py`, `web/src/export/**`, `web/src/share/**`. Ownership tests for its routes (moving them from `OTHER_TRACKS` in `api/tests/test_a_api.py`), un-stubbing them in `api/tests/test_stubs.py` and `api/tests/test_contract.py`. |

Both use the models in `core/cutline_core/models/{exports,share}.py` and the helpers in
`storage_keys.py` and `captions.py` as they are; a change to them is a contract change
(regenerate with `make contract`).
