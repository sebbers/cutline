"""The kept timeline: cuts over word indices -> kept source ranges.

The algorithm is specified in docs/timeline.md and mirrored line for line in
web/src/timeline/timeline.ts. Both are tested against contracts/fixtures/timeline
(C3). Change the document first, then both implementations.
"""

from __future__ import annotations

from bisect import bisect_right
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

DEFAULT_PADDING_MS = 40
MAX_SAFE_INT = 2**53 - 1

ErrorCode = Literal["invalid_duration", "invalid_padding", "invalid_words", "invalid_cut", "invalid_time"]


class TimelineError(ValueError):
    def __init__(self, code: ErrorCode, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code: ErrorCode = code


@dataclass(frozen=True, slots=True)
class Word:
    index: int
    start_ms: int
    end_ms: int


@dataclass(frozen=True, slots=True)
class WordCut:
    start_word: int
    end_word: int


@dataclass(frozen=True, slots=True)
class PauseCut:
    gap: int
    start_ms: int
    end_ms: int


Cut = WordCut | PauseCut


def _is_int(value: object) -> bool:
    """A real int (not bool) within the JS safe-integer range. Used for typed inputs."""
    return isinstance(value, int) and not isinstance(value, bool) and abs(value) <= MAX_SAFE_INT


def _as_int(value: object) -> int | None:
    """JSON-number semantics shared with TypeScript: 5 and 5.0 are the same integer.

    JavaScript's JSON.parse cannot tell 5.0 from 5, so Python accepts an integral
    float too (and returns it as an int). Anything else, including bool, is None.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if abs(value) <= MAX_SAFE_INT else None
    if isinstance(value, float) and value.is_integer() and abs(value) <= MAX_SAFE_INT:
        return int(value)
    return None


def _mid(a: int, b: int) -> int:
    return a + (b - a) // 2


@dataclass(frozen=True, slots=True)
class Timeline:
    kept: tuple[tuple[int, int], ...]
    offsets: tuple[int, ...]
    total_ms: int

    def source_to_edited(self, t: int) -> int:
        tt = _as_int(t)
        if tt is None:
            raise TimelineError("invalid_time", f"time must be an integer, got {t!r}")
        t = max(tt, 0)
        # index of the last kept range with start <= t
        k = bisect_right(self.kept, t, key=lambda r: r[0]) - 1
        if k >= 0:
            start, end = self.kept[k]
            if t < end:
                return self.offsets[k] + (t - start)
        nxt = k + 1
        if nxt < len(self.kept):
            return self.offsets[nxt]
        return self.total_ms

    def edited_to_source(self, x: int) -> int:
        xx = _as_int(x)
        if xx is None:
            raise TimelineError("invalid_time", f"time must be an integer, got {x!r}")
        x = min(max(xx, 0), self.total_ms)
        if not self.kept:
            return 0
        if x == self.total_ms:
            return self.kept[-1][1]
        k = bisect_right(self.offsets, x) - 1
        return self.kept[k][0] + (x - self.offsets[k])

    def to_json(self) -> dict[str, Any]:
        return {"kept": [[s, e] for s, e in self.kept], "total_ms": self.total_ms}


def _validate(words: Sequence[Word], duration_ms: int, cuts: Sequence[Cut], padding_ms: int) -> None:
    if not _is_int(duration_ms) or duration_ms < 0:
        raise TimelineError("invalid_duration", f"duration_ms must be an integer >= 0, got {duration_ms!r}")
    if not _is_int(padding_ms) or padding_ms < 0:
        raise TimelineError("invalid_padding", f"padding_ms must be an integer >= 0, got {padding_ms!r}")
    prev_end = 0
    for i, w in enumerate(words):
        if not isinstance(w, Word) or not (_is_int(w.index) and _is_int(w.start_ms) and _is_int(w.end_ms)):
            raise TimelineError("invalid_words", f"word {i} has non-integer fields")
        if w.index != i:
            raise TimelineError("invalid_words", f"word at position {i} has index {w.index}")
        if w.start_ms < 0 or w.end_ms < w.start_ms or w.end_ms > duration_ms:
            raise TimelineError("invalid_words", f"word {i} has bad times [{w.start_ms}, {w.end_ms})")
        if i > 0 and w.start_ms < prev_end:
            raise TimelineError("invalid_words", f"word {i} overlaps word {i - 1}")
        prev_end = w.end_ms
    for j, c in enumerate(cuts):
        if isinstance(c, WordCut):
            ok = _is_int(c.start_word) and _is_int(c.end_word)
        elif isinstance(c, PauseCut):
            ok = _is_int(c.gap) and _is_int(c.start_ms) and _is_int(c.end_ms)
        else:
            ok = False
        if not ok:
            raise TimelineError("invalid_cut", f"cut {j} is malformed")


def compute_timeline(
    words: Sequence[Word],
    duration_ms: int,
    cuts: Sequence[Cut],
    padding_ms: int = DEFAULT_PADDING_MS,
) -> Timeline:
    _validate(words, duration_ms, cuts, padding_ms)
    n = len(words)

    def gap_start(g: int) -> int:
        return 0 if g == 0 else words[g - 1].end_ms

    def gap_end(g: int) -> int:
        return duration_ms if g == n else words[g].start_ms

    removed: list[tuple[int, int]] = []
    spans: list[tuple[int, int]] = []

    for c in cuts:
        if isinstance(c, WordCut):
            s = min(max(c.start_word, 0), n)
            e = min(max(c.end_word, 0), n)
            if s < e:
                spans.append((s, e))
        else:
            g = c.gap
            if g < 0 or g > n:
                continue
            lo = gap_start(g) + (0 if g == 0 else padding_ms)
            hi = gap_end(g) - (0 if g == n else padding_ms)
            a = max(c.start_ms, lo)
            b = min(c.end_ms, hi)
            if a < b:
                removed.append((a, b))

    spans.sort()
    merged_spans: list[tuple[int, int]] = []
    for s, e in spans:
        if merged_spans and s <= merged_spans[-1][1]:
            ps, pe = merged_spans[-1]
            merged_spans[-1] = (ps, max(pe, e))
        else:
            merged_spans.append((s, e))

    for s, e in merged_spans:
        left = 0 if s == 0 else _mid(words[s - 1].end_ms, words[s].start_ms)
        right = duration_ms if e == n else _mid(words[e - 1].end_ms, words[e].start_ms)
        removed.append((left, right))

    removed.sort()
    merged: list[tuple[int, int]] = []
    for a, b in removed:
        if merged and a <= merged[-1][1]:
            pa, pb = merged[-1]
            merged[-1] = (pa, max(pb, b))
        else:
            merged.append((a, b))

    kept: list[tuple[int, int]] = []

    def keep(a: int, b: int) -> None:
        # Touching kept ranges merge: an empty removed span (a cut zero-length word with
        # no gap around it) removes nothing, so it must not split a kept range.
        if kept and kept[-1][1] == a:
            kept[-1] = (kept[-1][0], b)
        else:
            kept.append((a, b))

    cursor = 0
    for a, b in merged:
        if a > cursor:
            keep(cursor, a)
        cursor = max(cursor, b)
    if cursor < duration_ms:
        keep(cursor, duration_ms)

    offsets: list[int] = []
    total = 0
    for s, e in kept:
        offsets.append(total)
        total += e - s

    return Timeline(kept=tuple(kept), offsets=tuple(offsets), total_ms=total)


def _parse_int_field(obj: Mapping[str, Any], key: str, code: ErrorCode) -> int:
    value = obj.get(key)
    parsed = _as_int(value)
    if parsed is None:
        raise TimelineError(code, f"{key} must be an integer, got {value!r}")
    return parsed


def timeline_from_json(data: Mapping[str, Any]) -> Timeline:
    """Compute a timeline from the JSON shape used by the fixtures and the API."""
    raw_duration = data.get("duration_ms")
    raw_padding = data.get("padding_ms", DEFAULT_PADDING_MS)
    raw_words = data.get("words")
    raw_cuts = data.get("cuts")
    duration_ms = _as_int(raw_duration)
    if duration_ms is None or duration_ms < 0:
        raise TimelineError("invalid_duration", f"duration_ms must be an integer >= 0, got {raw_duration!r}")
    padding_ms = _as_int(raw_padding)
    if padding_ms is None or padding_ms < 0:
        raise TimelineError("invalid_padding", f"padding_ms must be an integer >= 0, got {raw_padding!r}")
    if not isinstance(raw_words, list):
        raise TimelineError("invalid_words", "words must be a list")
    words: list[Word] = []
    for w in raw_words:
        if not isinstance(w, Mapping):
            raise TimelineError("invalid_words", "word must be an object")
        words.append(
            Word(
                index=_parse_int_field(w, "index", "invalid_words"),
                start_ms=_parse_int_field(w, "start_ms", "invalid_words"),
                end_ms=_parse_int_field(w, "end_ms", "invalid_words"),
            )
        )
    # Validate words before cuts, matching the documented order.
    _validate(words, duration_ms, [], padding_ms)
    if not isinstance(raw_cuts, list):
        raise TimelineError("invalid_cut", "cuts must be a list")
    cuts: list[Cut] = []
    for c in raw_cuts:
        if not isinstance(c, Mapping):
            raise TimelineError("invalid_cut", "cut must be an object")
        kind = c.get("kind")
        if kind == "words":
            cuts.append(
                WordCut(
                    start_word=_parse_int_field(c, "start_word", "invalid_cut"),
                    end_word=_parse_int_field(c, "end_word", "invalid_cut"),
                )
            )
        elif kind == "pause":
            cuts.append(
                PauseCut(
                    gap=_parse_int_field(c, "gap", "invalid_cut"),
                    start_ms=_parse_int_field(c, "start_ms", "invalid_cut"),
                    end_ms=_parse_int_field(c, "end_ms", "invalid_cut"),
                )
            )
        else:
            raise TimelineError("invalid_cut", f"unknown cut kind {kind!r}")
    return compute_timeline(words, duration_ms, cuts, padding_ms)
