# Rendering an export

How the `export` job (`worker/cutline_worker/export.py`, Track H) turns a saved edit into a
file. The contract it fulfils is `docs/export-and-share.md`; the kept ranges come from the
timeline function (`docs/timeline.md`), and nothing here does timeline math of its own.
Like the rest of Cutline, this was written by coding agents and checked by reviewer
agents and tests.

## The clock

All times are on the **container clock**: 0 is the start of the file, the same clock as
ffmpeg's filter graph and the browser's `currentTime`. The transcript, peaks and timeline
use it too: every audio path (transcribe, peaks, probe's measurement and this render)
starts with the same filter chain, `cutline_core.media.audio_clock_filters()`, so decoded
sample 0 is container time 0 everywhere (see "Audio" below and docs/timeline.md, "Clock"). An audio stream starting more than 10 s after the container
is refused as a permanent error.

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
   and pixel aspect applied, frame rate, colour, the audio's start), write the filter
   graph to a file and run one ffmpeg (argument list, the input-safety arguments, a
   timeout of 300 s + 4 s per second of source, killed on cancel).
4. **Verify (C4).** ffprobe the output; see below. A mismatch fails the export
   permanently and nothing is uploaded.
5. **Upload, then ready.** A fenced check first (this worker still holds the job and the
   export is still `rendering`), so a worker that stalled past its lease can't overwrite
   another run's objects. Then upload the file, `edit.vtt` and the sidecar under the
   `storage_keys` helpers (deterministic, so a rerun overwrites them), and in one fenced
   transaction set every key, `duration_ms`, `size_bytes`, `width`/`height` and `ready`,
   and publish. The `exports_ready_has_file` check refuses an incomplete ready row (C10).

## The filter graph

One ffmpeg run decodes the source once and re-encodes (H.264 `veryfast` CRF 20 with a
VBV cap + AAC 160 kb/s for mp4; AAC for m4a). No stream copy: copy cuts can only fall on
keyframes.

**Audio, sample-accurate.** First the lead: `cutline_core.media.audio_clock_filters()`,
the one clock rule that transcription, peaks and the duration measurement also use
(docs/timeline.md, "Clock": silence before the first audio frame, then the sample count),
and `apad` to the media's duration, so a kept range `[s, e)`
always yields exactly `e - s` of audio. Then one `atrim=start:end` per kept range, each
followed by `asetpts=PTS-STARTPTS` and a 5 ms `afade` in (when a cut precedes it) and out
(when a cut follows), and one `concat=n=N:v=0:a=1`. The fades sit inside the kept range,
so no cut sample is ever played, and a join never clicks.

Each frame must reach its range's atrim. Handing every frame to all N atrims costs N
filter calls per frame, which dominated long renders. So the ranges are split into about
sqrt(N) consecutive batches: an `asplit` feeds one `aselect` gate per batch (passing only
frames that overlap the batch's span) and the gate's own `asplit` feeds the batch's
atrims, about 2 sqrt(N) calls per frame. The ranges are sorted and disjoint, so only the
range being written ever holds frames: the graph streams.

**Video, frame-accurate.** A single chain instead of per-range trims, so frame rounding
can't accumulate over many joins:

- `select` keeps exactly the frames stamped inside a kept range;
- `setpts` moves each frame to its edited time: source time minus the cut time before it;
- both expressions are a balanced binary search over the range starts (ffmpeg's `if()`
  evaluates only the branch it takes), so a frame costs O(log N);
- `fps=<rate>:start_time=0` makes the rate constant and starts the video at 0 even when
  the first kept frame is later (a range starting between frames, or a gap in a variable
  frame rate source); a join's gap or overlap is under one frame;
- `tpad=stop_mode=clone:stop=-1` holds the last frame, so a video track shorter than the
  audio still reaches the end, and the output's `-t` ends the file at the edit's length.

Video and audio are both placed by the same edited clock, so they stay in sync across
any number of joins. The graph goes to ffmpeg as a file (`-/filter_complex` on ffmpeg 7,
`-filter_complex_script` before), since thousands of ranges would not fit in argv.

**Frame rate.** The source's `r_frame_rate` (its base rate) if it is within 24..60 fps,
else the average rate if that is, else the nearer bound. A variable-rate source's low
average never sets the output rate, and the output rate (never under 24 fps) is what C4's
one-frame tolerance uses.

**Picture.** Non-square pixels (for example 1440x1080 with 4:3 pixels) are first scaled
to their display size (`scale=1920:1080,setsar=1`), after ffmpeg's automatic rotation.
`source` then keeps the source framing (an odd edge loses a pixel: H.264 4:2:0 needs even
sizes). `16:9` and `9:16` take the largest centred crop of that shape and scale it down to
at most 1920x1080 / 1080x1920; a smaller crop keeps its own size, never upscaled. Then
`setsar=1`, `format=yuv420p`.

**HDR.** A source with an HLG (`arib-std-b67`) or PQ (`smpte2084`) transfer, as phones
record, is tone-mapped to SDR BT.709 when this ffmpeg has `zscale`: linearise
(`zscale`, BT.2020), `tonemap=hable`, back to BT.709 limited range, 8-bit, and the output
is tagged BT.709. Without `zscale` it is converted to 8-bit and tagged as the HDR it is
(BT.2020 + HLG/PQ), so players still display it correctly.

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

**Speed.** On a 10-minute 720p30 source, 1000 kept ranges render in about 30 s, against
about 23 s for the same file with no cuts (before the batching and binary search: about
130 s, nearly all of it in the audio graph).

## Verification (C4)

- Exactly one AAC audio stream, and for mp4 exactly one H.264 stream at the planned size;
  an m4a has no video stream.
- The audio track's duration (its mp4 edit list, which players honour) is within 10 ms of
  the timeline's `total_ms`. In the tests it is within 1 ms.
- The decoded audio is never shorter than that, and longer by at most one AAC frame
  (1024 samples) of encoder padding: ffmpeg's decoder doesn't trim the edit list's end.
- The video track, and the file's own duration, are within one frame of `total_ms` at
  the output rate (in practice the video is `total_ms` rounded up to a whole frame); for
  an m4a the file's duration is within 10 ms.

## Resources and failure

- Heavy lane (one export at a time, next to transcribe).
- Temp disk: free space is checked twice, not reserved (other jobs share the disk).
  Before downloading, there must be room for the source plus a 64 MB margin; after
  probing, room for the output's size bound plus the margin. The bound comes from the
  bitrate caps and the edit's length, and ffmpeg's `-fs` stops writing once the file
  reaches it (it may overshoot by about one packet plus the index). faststart moves the
  index within the same file, so it needs no second copy. An output cut short by `-fs`
  fails the C4 check.
- Progress: `-progress pipe:1`'s `out_time` as a fraction of `total_ms`, through
  `queue.set_progress` at most once a second, capped at 0.95; 1.0 after ready.
- Permanent errors (the export fails and the job goes dead): bad input, an unreadable
  source, audio starting too late, a crop or filter graph ffmpeg refuses for this input
  (they fail the same way every time), a temp path that isn't safe to name in a filter
  graph, and a C4 mismatch. Anything else (storage, an ffmpeg crash, a timeout, disk
  space) is retried; `on_export_dead` fails the export when the last attempt dies, and the
  worker's periodic upkeep fails queued/rendering exports whose `export:<id>` job is dead
  or missing.
- Cancellation (lost lease, shutdown) kills ffmpeg; the temp dir is removed off the event
  loop, shielded from a second cancel. A crash between upload and ready leaves the export
  `rendering`; the rerun renders again, overwrites the same keys and completes.

## Tests

`worker/tests/test_h_export.py` generates its sources: a tone whose frequency steps every
100 ms (position encoded in the audio) and a 25 fps video with the frame number written
in grey blocks, plus variants: audio starting 278 ms into the container, a 2.5 s video
with 3 s of audio, a variable-rate video with a 1 s gap, 1440x1080 with 4:3 pixels, and
10-bit HLG. For seeded random cut sets it checks the duration (C4), that the export's
audio inside every kept range is sample-for-sample that range of the source (a 1 ms
misalignment or leak fails it), that every 20 ms window sounds like the source it maps to
and never like a cut block, and that every frame comes from a kept range, shows what the
source shows there, with the first frame after each join from the new range. Also:
captions (C5, no cut word), aspect sizes and display geometry, HDR tone mapping and its
fallback, burn-in pixels (libass and drawtext), 300+ and 1000+ ranges, C2/C10 reruns
and crashes, fenced uploads, cancellation, permanent errors, the dead-letter hook.
