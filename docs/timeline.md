# The timeline function

The kept timeline turns an edit (cuts over word indices, plus pause cuts) into the
source ranges that are played and exported. It is implemented twice, identically:

- Python: `core/cutline_core/timeline.py` (export worker, api)
- TypeScript: `web/src/timeline/timeline.ts` (preview, transcript view, waveform)

Both are checked against `contracts/fixtures/timeline/*.json` (C3). Nothing else in
the codebase does timeline math. If this document and the code disagree, the code is
wrong: fix the document first, then both implementations, then the fixtures.

All values are integer milliseconds. Every intermediate value is a non-negative
integer, and the only division is the midpoint, which uses **floor division**
(`//` in Python, `Math.floor(x / 2)` in TypeScript; identical because the operand is
never negative).

## Clock

Every time in Cutline (words, pause cuts, kept ranges, peaks buckets, `duration_ms`,
and the source side of every mapping) is **milliseconds from the container start**:
ffprobe's `format.start_time` is time 0. That is the clock ffmpeg's filter graph uses
(the ffmpeg CLI subtracts `format.start_time` from every timestamp, and the export cuts
with `atrim` on those timestamps), and for a file whose container starts at 0 it is the
browser's `HTMLMediaElement.currentTime`.

- **The audio clock rule (one rule, written once).** `cutline_core.media.audio_clock_filters()`
  is a filter chain, `asetpts=N/SR/TB+STARTPTS,aresample=async=1:first_pts=0:min_hard_comp=0.1`,
  and every audio path starts with it: probe's duration measurement, the transcription PCM
  and the peaks (through `audio_decode_args`), and the export's audio chain
  (`export.audio_lead`). The rule is what Chrome plays:
  - **The first audio frame plays at its own container time**, and the gap before it is
    silence. A file's audio may start after its container (an mp4 with video at 0 and
    audio at 0.278 s: screen recordings, OBS, some phones); `aresample`'s `first_pts=0`
    pads that gap to the sample, from the frame's own timestamp, however small it is.
  - **After that, time is the sample count.** A timestamp jump inside the audio (a dropped
    stretch in a screen recording) is ignored: the samples play back to back. `asetpts`
    restamps every frame from the sample count, starting at the first frame's timestamp,
    so `aresample` sees no gap to fill; `min_hard_comp` is spelled out (at its 100 ms
    default) so the filter is the same text everywhere. Measured in Chrome (macOS, muted,
    AudioWorklet tap) with 300 ms and 50 ms jumps: a burst 2.0 s into the samples plays at
    `currentTime` 2.000 s in both. (Filling the jump with silence, as `aresample` alone
    does for jumps over 100 ms, would put it at 2.3 s: 300 ms off what the editor plays.)

  So decoded sample 0 is container time 0, a time read off the decoded audio is a
  container time, and transcript words, peaks, cuts, the export and the player agree.
- **The offset.** Probe records `audio.start_time - format.start_time` as
  `media.audio_offset_ms` (migration 0004). It fails the media permanently with a clear
  message when the offset is negative or more than 10 s.
- **`duration_ms`** is where the audio ends on this clock: the offset plus the audio's own
  length (measured by decoding, never read from the header).
- **Checked:** `worker/tests/test_int_clock.py`, on four fixtures with tone bursts: audio
  from 0.256 s (`late_audio_burst.mp4`), every stream late (`late_container_burst.mp4`,
  normalized at probe, below), and audio timestamp jumps of 300 ms and 50 ms
  (`audio_gap_300ms.mp4`, `audio_gap_50ms.mp4`). It runs the real handlers (probe,
  transcribe with a fake model that reports what it hears in the decoded audio, peaks,
  export): every burst's word and peaks are at the time Chrome plays it, an export of the
  whole edit has each burst at the same time, and an export with a cut has the kept bursts
  exactly where the timeline puts them and nothing loud anywhere else. The old decode
  (from the first audio sample) fails it, and so does `aresample` alone (the 300 ms case).
  In Chrome the late-audio burst plays at `currentTime` 1.277-1.477 s, from both `<video>`
  and `<audio>`.
- **A container that does not start at 0 is normalized at probe.** For a file whose every
  stream starts late (`format.start_time` > 0, e.g. 0.978 s), Chrome's `currentTime` counts
  from timestamp 0, not from `format.start_time` (measured: a burst at 1.999 s in Chrome,
  1.021 s on ffmpeg's clock), so the editor's preview would play cut audio. So before it
  measures anything, probe (`media.normalize_container`) remuxes an mp4/mov whose
  `format.start_time` is more than 1 ms from 0, or with a stream starting before it: stream
  copy of the first video (if any) and audio stream, metadata and chapters dropped, with the
  input-safety arguments, `-movflags +faststart`, as mp4 (mov if mp4 can't hold the
  streams). The ffmpeg CLI subtracts `format.start_time`, and the muxer writes an edit list
  for the B-frame and priming delays, so the result starts at 0 with the content at the same
  container time. (`-avoid_negative_ts make_zero` was tried and rejected: it zeroes the first
  *decode* timestamp, leaving the presentation start at the B-frame delay, 57-80 ms here, so
  it never reaches 0.) The remuxed file **overwrites the upload under the same storage key**
  (the original bytes are not kept), `media.size_bytes` is updated at the end of probe, and
  everything after (measurement, transcription, peaks, player, export) reads the normalized
  file. A rerun finds nothing to remux. A remux that fails, still doesn't start at 0, or
  ends up over the upload limit fails the media with a clear message. Checked in Chrome: the
  normalized fixture plays the burst at `currentTime` 1021 ms (`<video>` and `<audio>`, three
  runs each), where its transcript puts it; the original plays it at 1999 ms.
  mp3 and wav are not remuxed: an mp3's ~25 ms `start_time` is the decoder delay, which
  ffmpeg and the browser both drop (checked in Chrome: a burst at 1000 ms on our clock
  plays at `currentTime` 1001.4 ms), and a wav has no timestamps.

## Input

| field         | type                        | meaning |
|---------------|-----------------------------|---------|
| `words`       | list of `{index, start_ms, end_ms}` | the transcript's words in order |
| `duration_ms` | int                         | media duration |
| `cuts`        | list of cuts (below)        | the edit |
| `padding_ms`  | int, optional, default `40` | minimum silence kept next to a kept word by a pause cut |

Cut kinds (the `kind` field is the discriminator):

- **Word cut** `{"kind": "words", "start_word": s, "end_word": e}` removes words
  `s, s+1, …, e-1` (half-open `[s, e)`).
- **Pause cut** `{"kind": "pause", "gap": g, "start_ms": a, "end_ms": b}` removes the
  source span `[a, b)` inside gap `g`.

Let `n = len(words)` and `P = padding_ms`. Gaps are numbered `0..n`. Gap `g` is the
silence before word `g`:

- its left edge is `gapStart(g) = 0` if `g == 0`, else `words[g-1].end_ms`;
- its right edge is `gapEnd(g) = duration_ms` if `g == n`, else `words[g].start_ms`.

So gap `0` is the leading silence, gap `n` is the trailing silence, and with no words
gap `0` is the whole media.

## Validation (reject)

The function raises `TimelineError` (Python) / throws `TimelineError` (TS) with a
`code` when the input is structurally wrong. These are programming errors upstream,
not user mistakes.

- `invalid_duration`: `duration_ms` is not an integer, or is `< 0`.
- `invalid_padding`: `padding_ms` is not an integer, or is `< 0`.
- `invalid_words`: any of
  - a field is not an integer;
  - `words[i].index != i` (indices must be exactly `0..n-1`, in order);
  - `start_ms < 0`, `end_ms < start_ms`, or `end_ms > duration_ms`;
  - `words[i].start_ms < words[i-1].end_ms` (words may touch, never overlap).
- `invalid_cut`: a cut is not an object, its `kind` is not `"words"` or `"pause"`,
  or one of its numeric fields is not an integer.

"Integer" means a JSON number with no fractional part, at most
`2^53 - 1` in absolute value (JS safe integer). Booleans and numeric strings are not
integers. Because `JSON.parse` cannot tell `5.0` from `5`, the Python JSON entry point
(`timeline_from_json`) also accepts an integral float such as `5.0` and treats it as
`5`; `5.5` is rejected by both. Validation checks run in this order: duration,
padding, words, cuts, so the first failing group decides the error code.

Words are validated strictly (rejected, not repaired) because they come from our own
worker: whatever writes `words` rows must already have clamped them to the media and
removed overlaps.

## Normalization (clamp or ignore, never reject)

Cuts that are well-formed but out of range are clamped, and cuts that end up empty
are ignored. This lets the UI and agents send sloppy-but-meaningful edits.

- Word cut: `s = clamp(start_word, 0, n)`, `e = clamp(end_word, 0, n)`. If `s >= e`
  the cut is ignored (this covers empty and reversed spans).
- Pause cut: if `gap < 0` or `gap > n` the cut is ignored. Otherwise its span is
  clamped to the gap's **padded interior** `[lo, hi)`:
  - `lo = gapStart(g) + (g == 0 ? 0 : P)`
  - `hi = gapEnd(g) - (g == n ? 0 : P)`

  (the media start and end are not words, so they get no padding), then
  `a' = max(a, lo)`, `b' = min(b, hi)`. If `a' >= b'` the cut is ignored. In
  particular a pause cut in a gap shorter than `2P` between two words always
  disappears.

The padding is applied against both words of the gap whether or not they are
themselves cut; when a neighbour is cut, the word cut's own removed span covers that
side anyway, and the result is the union.

Word cuts are then sorted by `s` and merged: two spans merge when they overlap **or
touch** (`next.s <= current.e`). Duplicates collapse.

## Removed spans

Each merged word span `[s, e)` removes the source span `[L, R)`:

- `L = 0` if `s == 0` (cutting the first word also cuts the leading silence);
  otherwise `L = mid(words[s-1].end_ms, words[s].start_ms)`.
- `R = duration_ms` if `e == n` (cutting the last word also cuts the trailing
  silence); otherwise `R = mid(words[e-1].end_ms, words[e].start_ms)`.

where `mid(A, B) = A + (B - A) // 2`.

The midpoint is the boundary between a kept word and a cut word. When the gap is at
least `2P`, the midpoint is already at least `P` from the kept word's edge, so the
padding rule holds by construction; when the gap is smaller than `2P` the midpoint is
used as is. **Consequence: `padding_ms` never moves a word-cut boundary. It only
limits pause cuts.** A gap of zero gives a boundary exactly at the shared edge, so a
word is never clipped.

Each surviving pause cut removes `[a', b')`.

All removed spans (word and pause) are sorted by start and merged when they overlap
or touch (`next.start <= current.end`).

## Kept ranges

The kept ranges are the complement of the merged removed spans within
`[0, duration_ms)`, with empty ranges dropped and **touching kept ranges merged**. They
are therefore sorted, non-overlapping and never touch.

Touching kept ranges do occur before that merge: a word span can remove an empty span.
Cutting a zero-length word with no gap on either side, e.g. word 1 of
`0=[0,100) 1=[100,100) 2=[100,200)`, removes `[mid(100,100), mid(100,100)) = [100,100)`,
whose complement is `[0,100) [100,200)`. It removes no audio, so the result is the one
range `[0,200)`. (Which words are kept is still decided by the cut's indices: see
`edited_words` in docs/export-and-share.md.)

`total_ms` is the sum of `srcEnd - srcStart` over the kept ranges.

Each kept range `k` also has an edited offset `off_k`: the sum of the lengths of the
ranges before it. Kept range `k` occupies edited time `[off_k, off_k + len_k)`.

## Mapping

Both mapping functions take an integer and reject non-integers with
`invalid_time`.

`sourceToEdited(t)` / `source_to_edited(t)`:

1. `t = max(t, 0)`.
2. If `t` lies in kept range `k` (`srcStart_k <= t < srcEnd_k`), return
   `off_k + (t - srcStart_k)`.
3. Otherwise `t` is inside a cut, or exactly at the end of a kept range, or at/after
   the media end. **Snap forward**: return `off_k` of the first kept range with
   `srcStart_k > t`; if there is none, return `total_ms`.

The result is monotone non-decreasing in `t` and continuous at range ends (the end of
a kept range maps to the start of the next one in edited time).

`editedToSource(x)` / `edited_to_source(x)`:

1. `x = clamp(x, 0, total_ms)`.
2. If there are no kept ranges, return `0`.
3. If `x == total_ms`, return the `srcEnd` of the last kept range.
4. Otherwise find the kept range `k` with `off_k <= x < off_k + len_k` and return
   `srcStart_k + (x - off_k)`. An edited time exactly at a range boundary maps to
   the **start of the later range**, never the end of the earlier one.

Round trips:

- for every `t` inside a kept range, `editedToSource(sourceToEdited(t)) == t`;
- for every `x` in `[0, total_ms]`, `sourceToEdited(editedToSource(x)) == x`.

## Output

```json
{"kept": [[srcStart, srcEnd], ...], "total_ms": 1234}
```

Python returns a frozen `Timeline` dataclass (`kept`, `total_ms`, `offsets`,
`source_to_edited()`, `edited_to_source()`); TypeScript returns an object with the
same fields (`kept`, `total_ms`, `offsets`, `sourceToEdited()`, `editedToSource()`).

## Decisions, in one place

- **Rounding:** floor division, only in `mid`, only on non-negative operands.
- **Out-of-range indices:** clamped (word cuts) or ignored (pause cuts in a gap that
  does not exist). Never rejected. Empty and reversed spans are ignored.
- **Media start and end:** they are not words, so they get no padding. Cutting the
  first word removes everything from `0`; cutting the last word removes everything to
  `duration_ms`. A pause cut in gap `0` or gap `n` may reach the media edge.
- **Word-cut boundary:** the floor midpoint of the gap between the kept word and the
  cut word. With a gap of at least `2P` that is at least `P` from the kept word; below
  `2P` the midpoint is used as is; with a zero gap it is the shared edge.
- **Snapping:** a source time inside a cut maps to the start of the next kept range
  (or `total_ms` if none). An edited time on a boundary maps to the later range.
- **Touching kept ranges:** merged into one (an empty removed span removes nothing).
- **Clock:** every time is container time (below).

## Canonical cuts and editor helpers (TypeScript only)

`web/src/timeline/timeline.ts` also exports helpers for the editor. `normalizeCuts`
shares the normalization code above, and the others read only the words or a computed
`Timeline`, so none of them can disagree with `computeTimeline`:

- `normalizeCuts(input)` returns the smallest cut list with the same timeline: the
  normalization above (clamp, drop empty, merge touching or overlapping word spans), then
  pause cuts lying entirely inside a word cut's removed span are dropped and pause cuts in
  one gap that overlap or touch are merged. Word cuts come first by start word, then pause
  cuts by gap and start. The editor stores and saves cuts only in this form. It is not
  part of C3 (the api accepts any well-formed cuts), and it is tested on every fixture:
  the timeline is unchanged and the output is a fixed point.
- `gapBounds(words, duration_ms, g)` returns gap `g`'s `[gapStart(g), gapEnd(g))`.
- `removedRanges(timeline, duration_ms)` returns the complement of `kept` within
  `[0, duration_ms)`: the cut regions the waveform shades.
- `editedSourcePieces(timeline, editedStart, editedEnd)` splits the edited span
  `[editedStart, editedEnd)` into the stretches of source it plays, in order: each piece
  is `{editedStart, sourceStart, length}`, clipped to the span and to the edit (`[0,
  total_ms)`), and consecutive pieces meet at a join (a cut between them in the source).
  It reads only `kept` and `offsets`. The bounds may be fractional (the waveform passes
  pixel columns), and the pieces are then fractional too; an empty span, a span past the
  end or an empty edit gives no pieces. At every integer `x` inside a piece,
  `sourceStart + (x - editedStart)` equals `editedToSource(x)`, which its tests check.
  The waveform's "Show edit" view uses it to draw only the kept audio under each column.
  There is no Python twin yet: nothing on the server needs it.

## Fixture format

`contracts/fixtures/timeline/<name>.json`:

```json
{
  "description": "what it covers, with the hand calculation",
  "input": {"words": [...], "duration_ms": 5000, "cuts": [...], "padding_ms": 40},
  "expected": {"kept": [[0, 5000]], "total_ms": 5000},
  "source_to_edited": [[t, expected], ...],
  "edited_to_source": [[x, expected], ...]
}
```

`padding_ms` may be omitted to test the default. For a rejected input, `expected` is
`{"error": "<code>"}` and the mapping lists are absent. Every expected value in the
fixtures was computed by hand from this document, not produced by either
implementation. Both test suites also check the round-trip properties above on every
non-error fixture.
