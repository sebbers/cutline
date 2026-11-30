# Rendering an export

How the `export` job (`worker/cutline_worker/export.py`, Track H) turns a saved edit into a
file. The contract it fulfils is `docs/export-and-share.md`; the kept ranges come from the
timeline function (`docs/timeline.md`), and nothing here does timeline math of its own.
Like the rest of Cutline, this was written by coding agents and checked by reviewer
agents and tests.

## Steps

1. **Load and start.** In one fenced transaction (`queue.assert_held`): lock the export
   row, read the edit revision, the words of its pinned transcript (`edits.transcript_id`)
   and the media. A `ready` or `failed` export is left alone (C2). Unusable input (no
   media, media not ready, mp4 of audio-only media, an edit that removes everything)
   fails the export at once with a user-safe message. Otherwise `queued -> rendering`
   and an ExportEvent.
2. **Plan.** `compute_timeline(words, media.duration_ms, cuts)` gives the kept source
   ranges and the edited total. Captions: `edited_words` -> `build_cues` -> `to_webvtt`
   (`edit.vtt`, always) and `to_srt` / `to_webvtt` (the sidecar, when asked).
3. **Render.** Download the source to a temp dir, ffprobe it (display size with rotation
   and pixel aspect applied, frame rate), write the filter graph to a file and run one
   ffmpeg (argument list, the input-safety arguments, a timeout of 300 s + 4 s per
   second of source, killed on cancel).
4. **Verify (C4).** ffprobe the output; see below. A mismatch fails the export
   permanently and nothing is uploaded.
5. **Upload, then ready.** Upload the file, `edit.vtt` and the sidecar under the
   `storage_keys` helpers (deterministic, so a rerun overwrites them), then in one fenced
   transaction set every key, `duration_ms`, `size_bytes`, `width`/`height` and `ready`,
   and publish. The `exports_ready_has_file` check refuses an incomplete ready row (C10).

## The filter graph

One ffmpeg run decodes the source once and re-encodes (H.264 `veryfast` CRF 20 with a
VBV cap + AAC 160 kb/s for mp4; AAC for m4a). No stream copy: copy cuts can only fall on
keyframes.

**Audio, sample-accurate.** `asplit` hands the decoded audio to one `atrim=start:end` per
kept range, each followed by `asetpts=PTS-STARTPTS` and a 5 ms `afade` in (when a cut
precedes it) and out (when a cut follows), then `concat=n=N:v=0:a=1`. The fades sit
inside the kept range, so no cut sample is ever played, and a join never clicks. Because
the ranges are sorted and disjoint, only the range being written ever holds frames: the
graph streams whatever the number of ranges (300 ranges of a 12 s file render in about a
second).

**Video, frame-accurate.** A single chain instead of per-range trims, so frame rounding
can't accumulate over many joins:

- `select` keeps exactly the frames stamped inside a kept range
  (`gte(t,s)*lt(t,e)` summed over the ranges);
- `setpts` moves each frame to its edited time: source time minus the cut time before
  it, one step term per range;
- `fps` makes the rate constant again (a join's gap or overlap is under one frame),
  `tpad` repeats the last frame, and the output's `-t` ends the file at the edit's
  length.

Video and audio are both placed by the same edited clock, so they stay in sync across
any number of joins. The graph goes to ffmpeg as a file (`-/filter_complex` on ffmpeg 7,
`-filter_complex_script` before), since thousands of ranges would not fit in argv.

**Picture.** `source` keeps the source framing (an odd edge loses a pixel: H.264 4:2:0
needs even sizes). `16:9` and `9:16` take the largest centred crop of that shape and scale
it down to at most 1920x1080 / 1080x1920; a smaller crop keeps its own size, never
upscaled. Then `setsar=1`, `format=yuv420p`.

**Burned-in captions.** After the crop and scale, so they are sized for the output. With
libass (the normal case) an ASS script is generated: the cues from `build_cues` of the
same edited words, with lines of at most 42 characters (26 on a portrait picture), white
text in a 60%-opaque black box, bottom centre, font about 5.5% of the picture height
(capped so a full line fits), and margins of 5% at the sides and 6% (8% portrait) at the
bottom. The font family is fontconfig's generic `Sans`, so no font ships with Cutline.
Without libass the worker falls back to one `drawtext` per cue (text read from files,
`expansion=none`); with neither filter the export fails with a message asking for a
caption file instead.

**Container.** `-movflags +faststart`; `-map_metadata -1 -map_chapters -1 -sn -dn`, so
nothing from the source container (titles, chapters, other streams) reaches the export.

## Verification (C4)

- Exactly one AAC audio stream, and for mp4 exactly one H.264 stream at the planned size;
  an m4a has no video stream.
- The audio track's duration (its mp4 edit list, which players honour) is within 10 ms of
  the timeline's `total_ms`. In the tests it is exact.
- The decoded audio is never shorter than that, and longer by at most one AAC frame
  (1024 samples) of encoder padding: ffmpeg's decoder doesn't trim the edit list's end.
- The video track is within one frame of `total_ms` (in practice it is `total_ms`
  rounded up to a whole frame).

## Resources and failure

- Heavy lane (one export at a time, next to transcribe).
- Temp disk: the source's size is checked against free space before downloading, and the
  output's bound before rendering; `-fs` caps the output at that bound (the VBV cap
  makes it a real bound).
- Progress: `-progress pipe:1`'s `out_time` as a fraction of `total_ms`, through
  `queue.set_progress` at most once a second, capped at 0.95; 1.0 after ready.
- A permanent error (bad input, unreadable source, C4 mismatch) marks the export failed
  and the job dead. Anything else (storage, ffmpeg crash, timeout, disk) is retried;
  `on_export_dead` fails the export when the last attempt dies, and the worker's periodic
  upkeep fails queued/rendering exports whose `export:<id>` job is dead or missing.
- Cancellation (lost lease, shutdown) kills ffmpeg and removes the temp dir. A crash
  between upload and ready leaves the export `rendering`; the rerun renders again,
  overwrites the same keys and completes.

## Tests

`worker/tests/test_h_export.py` generates its sources: a tone whose frequency steps every
100 ms (position encoded in the audio) and a 25 fps video with the frame number written
in grey blocks. For seeded random cut sets it checks the duration (C4), that the
export's audio inside every kept range is sample-for-sample that range of the source
(a 1 ms misalignment or leak fails it), that every 20 ms window sounds like the source it
maps to and never like a cut block, and that every frame comes from a kept range, within
a frame of where the timeline puts it, with the first frame after each join from the new
range. Also: captions (C5, no cut word), aspect sizes, burn-in pixels (libass and
drawtext), 300+ ranges, C2/C10 reruns and crashes, cancellation, the dead-letter hook.
