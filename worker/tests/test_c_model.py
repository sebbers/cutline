"""End-to-end transcription with the REAL faster-whisper tiny.en model (Track C).

Off by default: it downloads the model (~75 MB) on first run. Run it with

    CUTLINE_RUN_MODEL_TESTS=1 make test-py

The fixture is macOS `say` reading "The quick brown fox jumps over the lazy dog.
Then the dog wakes up and chases the fox across the green field. Everyone in the
village laughs at the funny animals." (9.3 s, 16 kHz mono AAC).
"""

from __future__ import annotations

import os
import re
import time
from pathlib import Path

import pytest

from cutline_core.media import probe_and_check
from cutline_core.settings import Settings
from cutline_worker.transcribe import FasterWhisperTranscriber, transcribe_file, validate_words

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("CUTLINE_RUN_MODEL_TESTS") != "1",
        reason="set CUTLINE_RUN_MODEL_TESTS=1 to run the real whisper model",
    ),
    pytest.mark.timeout(600),
]

FIXTURE = Path(__file__).parent / "fixtures" / "speech_9s.m4a"


async def test_tiny_en_transcribes_the_say_clip(tmp_path: Path) -> None:
    probe = await probe_and_check(FIXTURE, Settings())
    transcriber = FasterWhisperTranscriber("tiny.en", "int8")
    started = time.monotonic()
    result = await transcribe_file(
        FIXTURE, duration_ms=probe.duration_ms, transcriber=transcriber, workdir=tmp_path
    )
    elapsed = time.monotonic() - started
    texts = [re.sub(r"[^a-z]", "", w.text.lower()) for w in result.words]
    print(f"\ntiny.en: {elapsed:.1f}s (including model load), {len(result.words)} words")
    print(" ".join(f"{w.text}[{w.start_ms}-{w.end_ms}]" for w in result.words))

    for expected in ["quick", "brown", "fox", "lazy", "dog", "village", "animals"]:
        assert expected in texts, f"{expected!r} not in {texts}"
    assert result.language == "en"
    validate_words(result.words, probe.duration_ms)
    # The words are spread over the clip, in order, not piled up at zero.
    assert result.words[0].start_ms < 1500 and result.words[-1].end_ms > 7000
    fox = texts.index("fox")
    dog = texts.index("dog")
    assert result.words[fox].start_ms < result.words[dog].start_ms
