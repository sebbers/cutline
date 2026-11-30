# Peaks file format (version 1)

The worker's `peaks` job writes one peaks file per media (`worker/cutline_worker/peaks.py`).
The browser fetches it from `media.peaks_url` and draws the waveform on canvas at any
zoom. It is designed to be read with one `DataView` and one `Int16Array`.

## Layout

Every multi-byte value is **little-endian**. The header is 16 bytes, so the body
starts 2-byte aligned and can be viewed as an `Int16Array` without copying (every
browser platform is little-endian).

| offset | size | type      | field        | value |
|-------:|-----:|-----------|--------------|-------|
| 0      | 4    | ASCII     | magic        | `CLPK` |
| 4      | 1    | uint8     | version      | `1` |
| 5      | 1    | uint8     | sample format| `1` = int16 (the only one defined) |
| 6      | 2    | uint16    | bucket_ms    | `10` |
| 8      | 4    | uint32    | count        | number of buckets |
| 12     | 4    | uint32    | decoded_ms   | length of the decoded audio, in ms |
| 16     | 4 × count | int16 pairs | body | `min, max` for bucket 0, then bucket 1, … |

Bucket `i` covers source time `[i × bucket_ms, (i + 1) × bucket_ms)`. The last bucket
may be partial (it covers whatever audio is left). With `samples` the number of decoded
16 kHz samples, `count = ceil(samples / 160)` and `decoded_ms = floor(samples / 16)`.

The decode stops 1 s after the media's `duration_ms` (which probe measured by decoding
the audio, not read from the header), so `count` is at most `(duration_ms + 1000) / 10`.
If this decode runs well past `duration_ms` anyway, the media fails instead (C7).

The values are the raw minimum and maximum 16-bit PCM sample in the bucket, on the
full scale `-32768 … 32767`, with `min <= max`. Divide by 32768 for `[-1, 1)`.
Digital silence is `0, 0`.

The audio is the media's first audio stream, mixed down to mono and resampled to
16 kHz by ffmpeg before the reduction (160 samples per bucket). That is enough
detail for a waveform and keeps an hour of audio cheap to reduce.

Size: 4 bytes per 10 ms, about 1.4 MB per hour.

## Reading it in the browser

```ts
function parsePeaks(buf: ArrayBuffer) {
  const v = new DataView(buf);
  const magic = String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3));
  if (magic !== "CLPK" || v.getUint8(4) !== 1 || v.getUint8(5) !== 1) throw new Error("bad peaks file");
  const bucketMs = v.getUint16(6, true);
  const count = v.getUint32(8, true);
  const decodedMs = v.getUint32(12, true);
  const pairs = new Int16Array(buf, 16, count * 2); // pairs[2i] = min, pairs[2i + 1] = max
  return { bucketMs, count, decodedMs, pairs };
}
```

## Versioning

A reader must reject an unknown magic, version or sample format. A change to the
layout bumps the version, and the storage key includes it
(`peaks/<media_id>/v1.bin`), so old and new files never share a key.

## When it arrives

The peaks job runs alongside transcription and never changes the media state. The
worker runs it in its light lane (probe and peaks, 2 at a time by default), separate
from the heavy lane (transcribe and export, 1 at a time), so it never waits behind a long
transcription (`worker/cutline_worker/runner.py`, `CUTLINE_WORKER_LIGHT_*` /
`CUTLINE_WORKER_HEAVY_CONCURRENCY`).
"ready" means the transcript is written; `peaks_url` is set whenever peaks finish,
before or after that, and a MediaEvent is published when it is. The waveform view
should show a placeholder while `peaks_url` is null.
