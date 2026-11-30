# Cutline: spec

A browser editor for audio and video, where you edit the media by editing its transcript. You upload a file and get a transcript with a timing for every word. Delete words in the text and the media cuts to match. You can see the cuts on a waveform, play back the edited version straight away, and export it as a file with captions.

Cutline is written from scratch. No code, names, file formats or docs come from any other product.

## Users and the main path

One kind of user: someone cutting a podcast, interview or talk down to a clip.

1. Sign in with a magic link sent by email.
2. Upload an mp4, mov, m4a, mp3 or wav file, up to 500 MB and 60 minutes.
3. Watch the progress (uploaded → probing → transcribing → ready) arrive live.
4. Read the transcript next to the player and the waveform. Click a word to seek to it. The word being spoken is highlighted during playback.
5. Select words and delete them, or use the shortcuts: remove filler words ("um", "uh", "you know") and remove pauses longer than N ms. Undo and redo.
6. Play back the edited version. Playback skips the cut ranges without a gap you can hear.
7. Export an mp4 or m4a of the edit, with captions as a VTT/SRT sidecar or burned into the video. Choose 16:9 or 9:16 crop for video.
8. Share a link that only plays the edited version: a rendered export, never the source (see docs/export-and-share.md).

## Architecture

```
web/      React + TypeScript (Vite). Player, transcript, waveform (canvas), edit state.
core/     Python 3.12 package shared by api and worker: Pydantic models, SQL queries (asyncpg),
          the job queue, storage, ffprobe checks and the Python timeline function.
api/      FastAPI + asyncpg. Auth, projects, uploads, edits, jobs, exports, share links, SSE.
          Migrations are Alembic files that hold plain SQL.
worker/   Python 3.12. faster-whisper for transcription with word timestamps; ffmpeg for probing,
          peaks and export. Imports core/.
contracts/ openapi.json exported from the api's Pydantic models, the TypeScript types generated
          from it for web/, and the shared timeline fixtures.
mcp/      (phase 4) An MCP server that exposes editing as tools.
evals/    (phase 4) Eval cases for agent edits.
```

- **Job queue:** a Postgres table, claimed with `SELECT … FOR UPDATE SKIP LOCKED`. It has leases with heartbeats, a retry count and backoff, and a dead-letter state. There's no Redis.
- **Media storage:** an S3-compatible bucket (MinIO locally; Tigris on Fly). The browser uploads straight to it with a presigned multipart upload.
- **Live progress:** the worker sends Postgres `NOTIFY`. The api keeps one asyncpg `LISTEN` connection and fans each message out to that user's open server-sent-event streams. The browser polls as a fallback.
- **Queries:** plain SQL in `core/` query modules. No ORM, and no SQL in route handlers.
- **Transcription:** faster-whisper, `small.en` by default, int8 on CPU, run with `word_timestamps=True` and VAD filtering. The model is configurable. Long files are split into chunks at silences and stitched back together using the chunk offsets.
- **Waveform:** the worker computes peaks once (min/max per 10 ms bucket, stored as a binary file), and the browser draws them on canvas at any zoom.

## Data model (summary)

- `users`, `sessions`, `magic_links`
- `projects`: owner, title, created
- `media`: project, storage key, mime, duration_ms, sample rate, has_video, width/height, peaks key, audio offset (all times are container time: docs/timeline.md, "Clock")
- `transcripts`: media, model, language, version
- `words`: transcript, index, text, start_ms, end_ms, confidence, speaker (nullable); unique on (transcript, index)
- `edits`: project, revision (an integer that only goes up), a list of cut ranges given as word-index spans, and the base transcript version
- `jobs`: kind (probe | transcribe | peaks | export), payload, state, attempts, lease_until, last_error
- `exports`: project, edit revision, format, options, state, storage keys (file, captions sidecar, the edit's WebVTT), duration, size, width/height
- `share_links`: project, export (a ready one; its edit revision), token, revoked_at

The edit is stored as **cuts over word indices**, never as a modified copy of the transcript. Times are derived from the words.

## The edit model

- A cut is a half-open span `[startWord, endWord)` of word indices. A pause cut is a span of gaps between words, given in ms within one gap.
- The kept timeline is computed from the cuts. It is a sorted list of non-overlapping source ranges `[srcStart, srcEnd)` in ms, together with a map between source time and edited time in both directions.
- When a cut ends, the boundary is placed at the midpoint of the silence between the two words, with a short padding (default 40 ms), so a cut never clips a word.
- The same pure function computes the timeline in the browser (TypeScript) and in the export worker (Python). Both are tested against one shared set of fixtures (see C3).

## Correctness requirements

Each one has at least one test that would fail if it broke.

- **C1. No lost or duplicated jobs.** Two workers never run the same job at once. A job whose worker dies is picked up again once its lease runs out. Tested with real parallel workers against Postgres.
- **C2. Idempotent job effects.** Running a transcribe or export job twice gives one transcript version or one export, not two.
- **C3. One timeline, two languages.** The TypeScript and Python timeline functions give identical output on every fixture in `contracts/fixtures/timeline/*.json`, which includes adjacent cuts, overlapping cuts, cutting the first or last word, an empty edit, everything cut, and pause cuts next to word cuts.
- **C4. Export matches preview.** For a fixture media file and edit, the duration of the exported file is within 1 frame (video) or 10 ms (audio) of the kept-timeline duration. Every caption cue falls inside the exported duration, and no cue covers a cut word.
- **C5. Captions re-timed.** Captions after an edit come from the edited timeline, not the source timeline. No cue is empty, and no cue overlaps the next one.
- **C6. Stale edits rejected.** Saving an edit with an old `revision` returns 409. Two tabs can't silently overwrite each other.
- **C7. Uploads are safe.** Size and duration limits are checked by ffprobe, not trusted from the client. Files that aren't media are rejected. The object key is generated by the server.
- **C8. Access control.** Every project, media, export and share route checks ownership. A revoked share link returns 404. There is a test for every route.
- **C9. Seamless preview.** Playback across a cut boundary has no gap you can hear: the next range is scheduled ahead of time, not by seeking when a `timeupdate` event fires. An automated test checks the scheduling logic, and a manual QA step checks the sound.
- **C10. Worker crash safety.** If the worker is killed during transcription or export, no partial transcript or partial export is ever shown as ready.

## Not in scope (v1)

Multi-track editing, overdub or voice cloning, collaboration on one project at the same time, speaker diarization (the field exists but stays empty in v1), payments.

## Deploy

Fly.io: `web` as static files served by `api`, one `api` app, one `worker` app (performance-cpu, 4 GB RAM, with the model baked into the image), Fly Managed Postgres, Tigris for media. The demo account limits uploads to 10 minutes so CPU transcription stays quick. Fly no longer offers GPUs (ended 2026-08-01). If CPU transcription is too slow, move only the transcribe job to a per-second GPU service (Modal or RunPod) behind the same job queue.
