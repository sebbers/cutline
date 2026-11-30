"""Kept words in edited time, caption cues, and WebVTT/SRT output (C4, C5).

Pure functions shared by the export worker (Track H: edit.vtt, the sidecar, burn-in)
and the api (Track I: the share page's words). Time math goes through
`cutline_core.timeline.Timeline.source_to_edited` only; nothing here computes ranges.

Pipeline: `edited_words(words, timeline, cuts)` -> `build_cues(...)` ->
`to_webvtt(cues)` / `to_srt(cues)`.

Privacy and C4/C5 rest on one rule: **which words are kept is decided by the word cuts,
by index, not by the timeline**. A zero-length word that is cut removes no audio, so
the timeline alone can't tell it was cut; deciding by index guarantees that the text of
a cut word never reaches a cue or the share page.

Track H owns this module from Phase 3 on; the signatures here are the contract.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Protocol

from cutline_core.timeline import Cut, Timeline, WordCut

DEFAULT_MAX_CHARS = 42
DEFAULT_MAX_LINES = 2
DEFAULT_MAX_DURATION_MS = 6000
DEFAULT_MIN_GAP_MS = 1000

_SPACE = re.compile(r"\s+")
_LSAQUO = "\N{SINGLE LEFT-POINTING ANGLE QUOTATION MARK}"
_RSAQUO = "\N{SINGLE RIGHT-POINTING ANGLE QUOTATION MARK}"
# A sentence ends with . ? ! or an ellipsis, optionally followed by closing quotes or brackets.
_ELLIPSIS = "\N{HORIZONTAL ELLIPSIS}"
_CLOSERS = "\"')]\N{RIGHT DOUBLE QUOTATION MARK}\N{RIGHT SINGLE QUOTATION MARK}"
_SENTENCE_END = re.compile(f"[.?!{_ELLIPSIS}][{re.escape(_CLOSERS)}]*$")


class SourceWord(Protocol):
    """A transcript word in source time. TranscriptWord and the words query rows fit."""

    @property
    def index(self) -> int: ...
    @property
    def text(self) -> str: ...
    @property
    def start_ms(self) -> int: ...
    @property
    def end_ms(self) -> int: ...


@dataclass(frozen=True, slots=True)
class EditedWord:
    """A kept word. `index` is its source index (internal: never sent to a viewer).

    `start_ms`/`end_ms` are edited time: milliseconds into the exported file.
    """

    index: int
    text: str
    start_ms: int
    end_ms: int


@dataclass(frozen=True, slots=True)
class Cue:
    """One caption cue in edited time, [start_ms, end_ms), with 1..max_lines non-empty lines.

    `word_indices` are the source indices of the words it shows (for checks; not output).
    """

    start_ms: int
    end_ms: int
    lines: tuple[str, ...]
    word_indices: tuple[int, ...]

    @property
    def text(self) -> str:
        return "\n".join(self.lines)


def cut_word_indices(cuts: Iterable[Cut], n_words: int) -> set[int]:
    """The indices removed by word cuts, clamped to [0, n_words) like the timeline does."""
    out: set[int] = set()
    for c in cuts:
        if isinstance(c, WordCut):
            s = min(max(c.start_word, 0), n_words)
            e = min(max(c.end_word, 0), n_words)
            out.update(range(s, e))
    return out


def edited_words(words: Sequence[SourceWord], timeline: Timeline, cuts: Iterable[Cut]) -> list[EditedWord]:
    """The words that survive `cuts`, in order, with times mapped to edited time.

    `words` are the transcript's words in index order and `timeline` is
    `compute_timeline(...)` of the same words and cuts.

    - A word inside a word cut (by index) is dropped, always.
    - A kept word maps to `[source_to_edited(start), source_to_edited(end))`. That
      function counts the kept milliseconds before a point, so the span is exactly the
      edited image of the word's kept audio.
    - Partial overlap: a kept word whose source span is partly removed (impossible when
      the timeline comes from these cuts: word-cut boundaries sit in the gaps and pause
      cuts stay inside them) is clipped to its kept part by the rule above. A word with
      positive duration and no kept audio at all is dropped. A zero-length kept word is
      kept, at its edited point.

    Results lie in [0, timeline.total_ms], are sorted, and never overlap.
    """
    removed = cut_word_indices(cuts, len(words))
    out: list[EditedWord] = []
    for w in words:
        if w.index in removed:
            continue
        start = timeline.source_to_edited(w.start_ms)
        end = timeline.source_to_edited(w.end_ms)
        if end == start and w.end_ms > w.start_ms:
            continue  # all of its audio is cut
        out.append(EditedWord(index=w.index, text=w.text, start_ms=start, end_ms=end))
    return out


def _clean(text: str) -> str:
    return _SPACE.sub(" ", text).strip()


def _wrap(tokens: Sequence[str], max_chars: int) -> list[str]:
    """Greedy line wrap. A single token longer than max_chars gets a line of its own."""
    lines: list[str] = []
    for tok in tokens:
        if lines and len(lines[-1]) + 1 + len(tok) <= max_chars:
            lines[-1] = f"{lines[-1]} {tok}"
        else:
            lines.append(tok)
    return lines


def build_cues(
    words: Sequence[EditedWord],
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    max_lines: int = DEFAULT_MAX_LINES,
    max_duration_ms: int = DEFAULT_MAX_DURATION_MS,
    min_gap_ms: int = DEFAULT_MIN_GAP_MS,
) -> list[Cue]:
    """Group kept words (edited time, from `edited_words`) into caption cues (C5).

    Greedy, in order. A new cue starts before a word when:
    - the previous word ends a sentence (. ? ! or an ellipsis, maybe then a quote);
    - the silence since the previous word is at least `min_gap_ms` (a long pause);
    - wrapping the cue's text with the word would need more than `max_lines` lines of at
      most `max_chars` characters;
    - the cue would then last longer than `max_duration_ms`.

    Each cue spans [first word start, last word end), cut short at
    `start + max_duration_ms` (only a single word that long can reach that). Words whose
    text is blank are skipped, and a cue of only zero-length words (zero duration) is
    dropped, so no cue is empty. Lines hold at most `max_chars` characters, except a
    single word longer than that, which gets a line of its own.

    Guarantees, given sorted non-overlapping words in [0, total]: every cue has text and
    positive duration, cues are sorted and never overlap (one may end where the next
    starts), every cue lies within [first word start, last word end] and so within the
    edit, and a cue holds only words it was given (so no cut word).
    """
    if max_chars < 1 or max_lines < 1 or max_duration_ms < 1 or min_gap_ms < 0:
        raise ValueError("max_chars, max_lines and max_duration_ms must be >= 1; min_gap_ms >= 0")

    cues: list[Cue] = []
    group: list[tuple[EditedWord, str]] = []

    def flush() -> None:
        if not group:
            return
        start = group[0][0].start_ms
        end = min(group[-1][0].end_ms, start + max_duration_ms)
        if end > start:
            cues.append(
                Cue(
                    start_ms=start,
                    end_ms=end,
                    lines=tuple(_wrap([t for _, t in group], max_chars)),
                    word_indices=tuple(w.index for w, _ in group),
                )
            )
        group.clear()

    for w in words:
        text = _clean(w.text)
        if not text:
            continue
        if group:
            prev, prev_text = group[-1]
            if (
                _SENTENCE_END.search(prev_text)
                or w.start_ms - prev.end_ms >= min_gap_ms
                or len(_wrap([*(t for _, t in group), text], max_chars)) > max_lines
                or w.end_ms - group[0][0].start_ms > max_duration_ms
            ):
                flush()
        group.append((w, text))
    flush()
    return cues


def _timestamp(ms: int, sep: str) -> str:
    if ms < 0:
        raise ValueError(f"negative cue time {ms}")
    h, rem = divmod(ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, milli = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{milli:03d}"


def vtt_timestamp(ms: int) -> str:
    """`HH:MM:SS.mmm` (hours grow past two digits if they must)."""
    return _timestamp(ms, ".")


def srt_timestamp(ms: int) -> str:
    """`HH:MM:SS,mmm`."""
    return _timestamp(ms, ",")


def _vtt_escape(line: str) -> str:
    # WebVTT cue text: & and < start markup; > is escaped too so "-->" can't appear.
    return line.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _srt_escape(line: str) -> str:
    # SRT has no escapes, and players read <i>, <b> and <font> tags. Angle brackets become
    # single guillemets so text can't turn into markup or a "-->" arrow.
    return line.replace("<", _LSAQUO).replace(">", _RSAQUO)


def _cue_lines(cue: Cue) -> list[str]:
    """The cue's lines, each a single non-blank line (a blank line would end the cue)."""
    if cue.end_ms <= cue.start_ms:
        raise ValueError(f"cue [{cue.start_ms}, {cue.end_ms}) has no duration")
    lines = [t for t in (_clean(x) for x in cue.lines) if t]
    if not lines:
        raise ValueError(f"cue at {cue.start_ms} ms has no text")
    return lines


def to_webvtt(cues: Sequence[Cue]) -> str:
    """A WebVTT file: the `WEBVTT` header, then one block per cue, blank-line separated."""
    blocks = ["WEBVTT\n"]
    for cue in cues:
        text = "\n".join(_vtt_escape(t) for t in _cue_lines(cue))
        blocks.append(f"{vtt_timestamp(cue.start_ms)} --> {vtt_timestamp(cue.end_ms)}\n{text}\n")
    return "\n".join(blocks)


def to_srt(cues: Sequence[Cue]) -> str:
    """An SRT file: blocks numbered from 1, `HH:MM:SS,mmm` times, blank-line separated."""
    blocks = []
    for n, cue in enumerate(cues, start=1):
        text = "\n".join(_srt_escape(t) for t in _cue_lines(cue))
        blocks.append(f"{n}\n{srt_timestamp(cue.start_ms)} --> {srt_timestamp(cue.end_ms)}\n{text}\n")
    return "\n".join(blocks)
