"""Chunking, stitching and word normalization (Track C). No model is loaded here."""

from __future__ import annotations

import itertools
import math
import random
import subprocess
import sys
from pathlib import Path

import numpy as np
import numpy.typing as npt
import pytest

from cutline_core.timeline import TimelineError
from cutline_worker.transcribe import (
    CHUNK_MAX_MS,
    CHUNK_MIN_MS,
    ChunkTranscript,
    RawWord,
    TimedWord,
    normalize_words,
    parse_silences,
    plan_chunks,
    transcribe_file,
    validate_words,
)


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, timeout=120)


# --- plan_chunks -------------------------------------------------------------------


def test_short_file_is_one_chunk() -> None:
    assert plan_chunks(90_000, []) == [(0, 90_000)]
    assert plan_chunks(CHUNK_MAX_MS, [(50_000, 51_000)]) == [(0, CHUNK_MAX_MS)]
    assert plan_chunks(0, []) == []


def test_cuts_at_the_longest_silence_in_the_window() -> None:
    silences = [(20_000, 25_000), (40_000, 40_400), (70_000, 72_000), (130_000, 140_000)]
    # (20-25 s) is too early, (130-140 s) too late for the first chunk; 70-72 s is longest.
    chunks = plan_chunks(200_000, silences)
    assert chunks[0] == (0, 71_000)
    assert chunks[1] == (71_000, 135_000)
    assert chunks[-1][1] == 200_000


def test_no_silence_means_hard_cuts_at_max() -> None:
    assert plan_chunks(300_000, []) == [(0, 120_000), (120_000, 240_000), (240_000, 300_000)]


def test_chunks_are_contiguous_and_bounded_for_random_inputs() -> None:
    rng = random.Random(3)
    for _ in range(300):
        duration = rng.randint(1, 4 * 3600 * 1000)
        silences = []
        t = 0
        while t < duration:
            t += rng.randint(100, 90_000)
            length = rng.randint(1, 3000)
            silences.append((t, min(t + length, duration)))
            t += length
        chunks = plan_chunks(duration, silences)
        assert chunks[0][0] == 0 and chunks[-1][1] == duration
        for (_, b), (c, _) in itertools.pairwise(chunks):
            assert b == c
        for a, b in chunks:
            assert 0 < b - a <= CHUNK_MAX_MS
            if len(chunks) > 1:
                assert b - a >= CHUNK_MIN_MS


def test_a_small_remainder_is_split_evenly_not_left_as_a_sliver() -> None:
    assert plan_chunks(120_001, []) == [(0, 60_000), (60_000, 120_001)]
    assert plan_chunks(140_000, []) == [(0, 70_000), (70_000, 140_000)]
    # A silence too close to the end isn't used either: the remainder would be tiny.
    assert plan_chunks(125_000, [(118_000, 120_000)]) == [(0, 62_500), (62_500, 125_000)]
    # From max + min on, a hard cut at max leaves at least min.
    assert plan_chunks(150_000, []) == [(0, 120_000), (120_000, 150_000)]


def test_parse_silences() -> None:
    stderr = b"\n".join(
        [
            b"[silencedetect @ 0x1] silence_start: -0.0123",
            b"[silencedetect @ 0x1] silence_end: 1.5 | silence_duration: 1.51",
            b"size=N/A time=00:00:10.00",
            b"[silencedetect @ 0x1] silence_start: 8.25",
        ]
    )
    assert parse_silences(stderr, 10_000) == [(0, 1500), (8250, 10_000)]


# --- normalize_words ---------------------------------------------------------------


def test_normalize_repairs_and_reports() -> None:
    words = [
        TimedWord(" world", 1200.4, 1600.6, 0.9),
        TimedWord(" hello", 100.0, 1300.0, 1.2),  # overlaps the next word, confidence > 1
        TimedWord("  ", 1700.0, 1800.0, 0.5),  # empty after strip
        TimedWord("reversed", 2500.0, 2100.0, None),
        TimedWord("late", 4900.0, 5600.0, math.nan),  # past the end, NaN confidence
        TimedWord("bad", math.nan, 10.0, 0.5),
    ]
    rows, report = normalize_words(words, 5000)
    assert [r.text for r in rows] == ["hello", "world", "reversed", "late"]
    assert [r.index for r in rows] == [0, 1, 2, 3]
    assert (rows[0].start_ms, rows[0].end_ms) == (100, 1250)
    assert (rows[1].start_ms, rows[1].end_ms) == (1250, 1601)
    assert (rows[2].start_ms, rows[2].end_ms) == (2100, 2500)
    assert (rows[3].start_ms, rows[3].end_ms) == (4900, 5000)
    assert rows[0].confidence == 1.0 and rows[3].confidence is None
    assert report.dropped_empty == 1 and report.dropped_bad_time == 1
    assert report.swapped == 1 and report.clamped == 1 and report.overlaps_fixed == 1
    assert report.reordered and report.confidence_fixed == 2 and report.changed()
    validate_words(rows, 5000)


def test_normalize_keeps_good_words_untouched() -> None:
    words = [TimedWord("a", 0, 100, 0.5), TimedWord("b", 100, 250, 0.7), TimedWord("c", 300, 300, None)]
    rows, report = normalize_words(words, 400)
    assert [(r.start_ms, r.end_ms) for r in rows] == [(0, 100), (100, 250), (300, 300)]
    assert not report.changed() and report.zero_length == 1


def test_words_starting_at_or_after_the_end_are_dropped_not_squashed() -> None:
    words = [TimedWord("in", 100, 900), TimedWord("edge", 1000, 1200), TimedWord("past", 1500, 1600)]
    rows, report = normalize_words(words, 1000)
    assert [(r.text, r.start_ms, r.end_ms) for r in rows] == [("in", 100, 900)]
    assert report.dropped_out_of_range == 2 and report.zero_length == 0


def test_nul_characters_are_removed_from_text() -> None:
    rows, report = normalize_words([TimedWord("a\x00b", 0, 10), TimedWord("\x00", 20, 30)], 100)
    assert [r.text for r in rows] == ["ab"] and report.dropped_empty == 1


def test_validate_words_really_rejects_bad_words() -> None:
    rows, _ = normalize_words([TimedWord("a", 0, 100), TimedWord("b", 200, 300)], 300)
    with pytest.raises(TimelineError):
        validate_words(rows, 250)


def test_normalized_random_garbage_always_passes_timeline_validation() -> None:
    rng = random.Random(11)
    for _ in range(500):
        duration = rng.randint(0, 20_000)
        words = [
            TimedWord(
                rng.choice(["x", " y", "", "  z "]),
                rng.uniform(-3000, duration + 3000),
                rng.uniform(-3000, duration + 3000),
                rng.choice([None, rng.uniform(-1, 2), math.nan]),
            )
            for _ in range(rng.randint(0, 60))
        ]
        rows, _ = normalize_words(words, duration)
        validate_words(rows, duration)
        assert all(r.start_ms < duration for r in rows)
        for r in rows:
            assert r.confidence is None or 0.0 <= r.confidence <= 1.0
            assert r.text == r.text.strip() and r.text


# --- transcribe_file with a fake model ---------------------------------------------


class OffsetFake:
    """Emits two words per chunk at fixed chunk-relative times, and records chunk lengths."""

    model_name = "fake"

    def __init__(self) -> None:
        self.lengths_ms: list[int] = []

    def transcribe(self, audio: npt.NDArray[np.float32]) -> ChunkTranscript:
        assert audio.dtype == np.float32 and audio.ndim == 1
        n = len(self.lengths_ms)
        self.lengths_ms.append(audio.size // 16)
        # The second word deliberately runs past the chunk end; stitching must clip it.
        words = [RawWord(f" w{n}a", 1.0, 1.5, 0.9), RawWord(f" w{n}b", 2.0, 10_000.0, 0.8)]
        return ChunkTranscript(words=words, language="en")


async def test_long_file_is_chunked_at_silences_and_stitched(tmp_path: Path) -> None:
    # Speech-like tone for 70 s, 2 s of silence, tone for 70 s, 2 s silence, tone for 70 s.
    src = tmp_path / "long.m4a"
    tone = "sine=frequency=300:sample_rate=16000:duration={d}"
    quiet = "anullsrc=r=16000:cl=mono:d=2"
    ffmpeg(
        "-f", "lavfi", "-i", tone.format(d=70), "-f", "lavfi", "-i", quiet,
        "-f", "lavfi", "-i", tone.format(d=70), "-f", "lavfi", "-i", quiet,
        "-f", "lavfi", "-i", tone.format(d=70),
        "-filter_complex", "concat=n=5:v=0:a=1", "-c:a", "aac", "-b:a", "24k", str(src),
    )  # fmt: skip
    fake = OffsetFake()
    progress: list[tuple[int, int]] = []
    result = await transcribe_file(
        src,
        duration_ms=214_000,
        transcriber=fake,
        workdir=tmp_path,
        on_progress=lambda done, total: progress.append((done, total)),
    )
    # Cuts land in the middle of the two silences (71 s and 143 s), give or take the
    # encoder's ramp.
    assert len(result.chunks) == 3
    cut1, cut2 = result.chunks[0][1], result.chunks[1][1]
    assert abs(cut1 - 71_000) <= 300 and abs(cut2 - 143_000) <= 300
    assert progress == [(1, 3), (2, 3), (3, 3)]
    assert result.language == "en"
    texts = [w.text for w in result.words]
    assert texts == ["w0a", "w0b", "w1a", "w1b", "w2a", "w2b"]
    for i, (c_start, c_end) in enumerate(result.chunks):
        a, b = result.words[2 * i], result.words[2 * i + 1]
        assert (a.start_ms, a.end_ms) == (c_start + 1000, c_start + 1500)
        assert b.start_ms == c_start + 2000 and b.end_ms == min(c_end, 214_000)
    assert sum(fake.lengths_ms) == pytest.approx(result.chunks[-1][1], abs=5)
    validate_words(result.words, 214_000)


async def test_short_file_skips_silence_detection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    src = tmp_path / "short.wav"
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=300:sample_rate=16000:duration=3", str(src))

    async def boom(*args: object, **kwargs: object) -> list[tuple[int, int]]:
        raise AssertionError("silencedetect should not run for a short file")

    monkeypatch.setattr("cutline_worker.transcribe.detect_silences", boom)
    fake = OffsetFake()
    result = await transcribe_file(src, duration_ms=3000, transcriber=fake, workdir=tmp_path)
    assert result.chunks == [(0, 3000)]
    assert [(w.start_ms, w.end_ms) for w in result.words] == [(1000, 1500), (2000, 3000)]


class LateWordFake:
    model_name = "fake"

    def transcribe(self, audio: npt.NDArray[np.float32]) -> ChunkTranscript:
        seconds = audio.size / 16000
        return ChunkTranscript(
            words=[
                RawWord(" ok", 0.5, 1.0),
                RawWord(" ghost", seconds, seconds + 1),
                RawWord(" far", 99, 100),
            ],
            language=None,
        )


async def test_words_past_the_chunk_end_are_dropped(tmp_path: Path) -> None:
    src = tmp_path / "short.wav"
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=300:sample_rate=16000:duration=3", str(src))
    result = await transcribe_file(src, duration_ms=3000, transcriber=LateWordFake(), workdir=tmp_path)
    assert [(w.text, w.start_ms, w.end_ms) for w in result.words] == [("ok", 500, 1000)]


def test_importing_the_worker_does_not_load_faster_whisper() -> None:
    code = (
        "import sys\n"
        "import cutline_worker.handlers\n"
        "from cutline_worker.transcribe import default_transcriber\n"
        "from cutline_core.settings import Settings\n"
        "default_transcriber(Settings())\n"
        "assert 'faster_whisper' not in sys.modules\n"
    )
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
