"""C3, Python side: every shared fixture, exactly as written by hand.

The TypeScript side is web/src/timeline/timeline.fixtures.test.ts. Both read the same
files, so if either implementation drifts from the expected values, its suite fails.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from cutline_core.timeline import Timeline, TimelineError, timeline_from_json

FIXTURE_DIR = Path(__file__).resolve().parents[2] / "contracts" / "fixtures" / "timeline"
FIXTURES = sorted(FIXTURE_DIR.glob("*.json"))


def _load(path: Path) -> dict[str, Any]:
    data: dict[str, Any] = json.loads(path.read_text())
    return data


def test_fixture_set_is_complete() -> None:
    names = {p.stem for p in FIXTURES}
    assert len(names) >= 15
    for required in (
        "empty_edit",
        "everything_cut",
        "single_word_cut",
        "first_word_cut",
        "last_word_cut",
        "adjacent_cuts",
        "overlapping_cuts",
        "duplicate_cuts",
        "pause_cut_alone",
        "pause_cut_adjacent_to_word_cut",
        "tiny_gap_below_2p_word_cut",
        "zero_gap_touching_words",
        "long_leading_trailing_silence_first_cut",
        "long_leading_trailing_silence_last_cut",
        "mapping_round_trips",
    ):
        assert required in names, required


@pytest.mark.parametrize("path", FIXTURES, ids=[p.stem for p in FIXTURES])
def test_fixture(path: Path) -> None:
    fx = _load(path)
    expected = fx["expected"]
    if "error" in expected:
        with pytest.raises(TimelineError) as exc:
            timeline_from_json(fx["input"])
        assert exc.value.code == expected["error"]
        assert "source_to_edited" not in fx and "edited_to_source" not in fx
        return

    tl = timeline_from_json(fx["input"])
    assert tl.to_json() == expected
    for t, want in fx.get("source_to_edited", []):
        assert tl.source_to_edited(t) == want, f"source_to_edited({t})"
    for x, want in fx.get("edited_to_source", []):
        assert tl.edited_to_source(x) == want, f"edited_to_source({x})"
    _check_invariants(tl, fx["input"])


def _check_invariants(tl: Timeline, inp: dict[str, Any]) -> None:
    duration = int(inp["duration_ms"])
    prev_end = -1
    for s, e in tl.kept:
        assert isinstance(s, int) and isinstance(e, int)
        assert 0 <= s < e <= duration
        assert s > prev_end, "kept ranges must be sorted and never touch"
        prev_end = e
    assert tl.total_ms == sum(e - s for s, e in tl.kept)
    # Round trips (docs/timeline.md, "Mapping").
    for s, e in tl.kept:
        for t in {s, (s + e) // 2, e - 1}:
            assert tl.edited_to_source(tl.source_to_edited(t)) == t
    step = max(1, tl.total_ms // 50)
    for x in [*range(0, tl.total_ms + 1, step), tl.total_ms]:
        assert tl.source_to_edited(tl.edited_to_source(x)) == x
    # Monotone source -> edited.
    last = 0
    for t in range(-10, duration + 10, max(1, duration // 200)):
        cur = tl.source_to_edited(t)
        assert cur >= last
        last = cur


def test_mapping_rejects_non_integers() -> None:
    tl = timeline_from_json({"words": [], "duration_ms": 100, "cuts": []})
    for bad in (1.5, True, "3", None):
        with pytest.raises(TimelineError) as exc:
            tl.source_to_edited(bad)  # type: ignore[arg-type]
        assert exc.value.code == "invalid_time"
        with pytest.raises(TimelineError):
            tl.edited_to_source(bad)  # type: ignore[arg-type]
    assert tl.source_to_edited(5.0) == 5  # type: ignore[arg-type]
