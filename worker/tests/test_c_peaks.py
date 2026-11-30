"""Peaks: the min/max reduction, the file format and the real ffmpeg decode (Track C)."""

from __future__ import annotations

import struct
import subprocess
from pathlib import Path

import numpy as np
import pytest

from cutline_worker.peaks import (
    HEADER_SIZE,
    SAMPLES_PER_BUCKET,
    PeaksAccumulator,
    compute_peaks,
    parse_peaks,
)


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, timeout=60)


def test_header_layout_is_what_the_doc_says() -> None:
    acc = PeaksAccumulator()
    acc.feed(np.zeros(SAMPLES_PER_BUCKET * 3, dtype="<i2").tobytes())
    data = acc.finish()
    assert HEADER_SIZE == 16
    # Read it the way the browser will, field by field, little-endian.
    assert data[0:4] == b"CLPK"
    assert data[4] == 1  # version
    assert data[5] == 1  # sample format: int16
    assert struct.unpack_from("<H", data, 6)[0] == 10  # bucket ms
    assert struct.unpack_from("<I", data, 8)[0] == 3  # count
    assert struct.unpack_from("<I", data, 12)[0] == 30  # decoded ms
    assert len(data) == HEADER_SIZE + 3 * 4


def test_min_max_per_bucket_across_arbitrary_feed_boundaries() -> None:
    rng = np.random.default_rng(7)
    samples = rng.integers(-32768, 32768, size=SAMPLES_PER_BUCKET * 5 + 37, dtype=np.int16)
    raw = samples.astype("<i2").tobytes()
    acc = PeaksAccumulator()
    # Odd-sized pieces, including splits in the middle of a sample.
    pos = 0
    for size in [1, 3, 319, 641, 2, 77, 10_000]:
        acc.feed(raw[pos : pos + size])
        pos += size
    bucket_ms, count, decoded_ms, pairs = parse_peaks(acc.finish())
    assert (bucket_ms, count) == (10, 6)
    assert decoded_ms == samples.size * 1000 // 16000
    for i in range(count):
        block = samples[i * SAMPLES_PER_BUCKET : (i + 1) * SAMPLES_PER_BUCKET]
        assert tuple(pairs[i]) == (block.min(), block.max())
    assert pairs[-1][0] <= pairs[-1][1]


def test_empty_audio_gives_an_empty_file() -> None:
    bucket_ms, count, decoded_ms, pairs = parse_peaks(PeaksAccumulator().finish())
    assert (bucket_ms, count, decoded_ms, pairs.shape) == (10, 0, 0, (0, 2))


def test_parse_rejects_wrong_magic_and_truncation() -> None:
    acc = PeaksAccumulator()
    acc.feed(np.ones(SAMPLES_PER_BUCKET * 2, dtype="<i2").tobytes())
    data = acc.finish()
    with pytest.raises(ValueError):
        parse_peaks(b"XXXX" + data[4:])
    with pytest.raises(ValueError):
        parse_peaks(data[:-4])


async def test_decode_tone_then_silence(tmp_path: Path) -> None:
    src = tmp_path / "x.wav"
    # 1 s of a half-scale tone, then 1 s of digital silence.
    ffmpeg(
        "-f", "lavfi", "-i", "sine=frequency=500:duration=1:sample_rate=44100,volume=0.5",
        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=1",
        "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1", str(src),
    )  # fmt: skip
    bucket_ms, count, decoded_ms, pairs = parse_peaks(await compute_peaks(src))
    assert bucket_ms == 10
    assert abs(count - 200) <= 1 and abs(decoded_ms - 2000) <= 10
    tone, silence = pairs[5:95], pairs[105:195]
    # lavfi's sine is 1/8 of full scale, so with volume=0.5 the peaks are about +-2048.
    assert np.all(tone[:, 1] > 1500) and np.all(tone[:, 0] < -1500)
    assert np.all(np.abs(silence) <= 2)


async def test_decode_stereo_video_uses_first_audio_stream(tmp_path: Path) -> None:
    src = tmp_path / "v.mp4"
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc=size=64x64:rate=5:duration=3",
        "-f", "lavfi", "-i", "sine=frequency=300:duration=3",
        "-ac", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(src),
    )  # fmt: skip
    _, count, decoded_ms, _ = parse_peaks(await compute_peaks(src))
    assert abs(decoded_ms - 3000) <= 50 and abs(count - 300) <= 5


async def test_long_file_streams_in_bounded_reads(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 10 minutes of silence: the accumulator must be fed many small blocks, not one.
    src = tmp_path / "long.m4a"
    ffmpeg("-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=600", "-c:a", "aac", "-b:a", "16k", str(src))
    sizes: list[int] = []
    original = PeaksAccumulator.feed

    def spy(self: PeaksAccumulator, data: bytes) -> None:
        sizes.append(len(data))
        original(self, data)

    monkeypatch.setattr(PeaksAccumulator, "feed", spy)
    _, count, _, _ = parse_peaks(await compute_peaks(src))
    assert abs(count - 60_000) <= 10
    assert len(sizes) > 100 and max(sizes) <= 32_000


async def test_decode_failure_raises(tmp_path: Path) -> None:
    bad = tmp_path / "bad.wav"
    bad.write_bytes(b"nope")
    with pytest.raises(RuntimeError):
        await compute_peaks(bad)
