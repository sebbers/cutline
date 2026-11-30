"""edited_words, build_cues, to_webvtt and to_srt (C4, C5), with property checks.

The property tests run seeded random transcripts and cuts (word cuts and pause cuts)
through the real timeline function. Every word has a unique text, so "no cut word in a
cue" is checked on the text as well as on the indices.
"""

from __future__ import annotations

import itertools
import random
import re
from dataclasses import dataclass

import pytest

from cutline_core.captions import (
    Cue,
    EditedWord,
    build_cues,
    cut_word_indices,
    edited_words,
    srt_timestamp,
    to_srt,
    to_webvtt,
    vtt_timestamp,
)
from cutline_core.models.media import TranscriptWord
from cutline_core.timeline import Cut, PauseCut, Timeline, Word, WordCut, compute_timeline


@dataclass(frozen=True)
class W:
    index: int
    text: str
    start_ms: int
    end_ms: int


def timeline_for(words: list[W], duration_ms: int, cuts: list[Cut]) -> Timeline:
    return compute_timeline([Word(w.index, w.start_ms, w.end_ms) for w in words], duration_ms, cuts)


def ew(index: int, text: str, start: int, end: int) -> EditedWord:
    return EditedWord(index=index, text=text, start_ms=start, end_ms=end)


# edited_words -----------------------------------------------------------------------


def test_edited_words_drops_cut_words_and_retimes_the_rest() -> None:
    words = [W(0, "Hello", 0, 400), W(1, "um", 500, 700), W(2, "world.", 800, 1200)]
    cuts: list[Cut] = [WordCut(1, 2)]
    tl = timeline_for(words, 1500, cuts)
    # Removed [mid(400,500), mid(700,800)) = [450, 750): 300 ms.
    assert tl.kept == ((0, 450), (750, 1500))
    assert edited_words(words, tl, cuts) == [ew(0, "Hello", 0, 400), ew(2, "world.", 500, 900)]


def test_edited_words_with_no_cuts_is_identity_in_time() -> None:
    words = [W(0, "a", 100, 200), W(1, "b", 200, 300)]
    tl = timeline_for(words, 400, [])
    assert edited_words(words, tl, []) == [ew(0, "a", 100, 200), ew(1, "b", 200, 300)]


def test_pause_cuts_shift_later_words_but_drop_none() -> None:
    words = [W(0, "a", 0, 100), W(1, "b", 2000, 2100)]
    cuts: list[Cut] = [PauseCut(1, 0, 5000)]  # clamped to [140, 1960)
    tl = timeline_for(words, 2200, cuts)
    assert edited_words(words, tl, cuts) == [ew(0, "a", 0, 100), ew(1, "b", 180, 280)]


def test_a_cut_zero_length_word_is_dropped_though_it_removes_no_audio() -> None:
    words = [W(0, "keep", 0, 100), W(1, "secret", 100, 100), W(2, "keep2", 100, 200)]
    cuts: list[Cut] = [WordCut(1, 2)]
    tl = timeline_for(words, 200, cuts)
    assert tl.total_ms == 200  # the timeline removes no audio for this cut...
    assert [w.text for w in edited_words(words, tl, cuts)] == ["keep", "keep2"]  # ...the index rule can


def test_word_cut_indices_are_clamped_like_the_timeline() -> None:
    assert cut_word_indices([WordCut(-3, 2), WordCut(5, 99), PauseCut(0, 0, 10)], 6) == {0, 1, 5}
    assert cut_word_indices([WordCut(4, 2)], 6) == set()


def test_partially_cut_kept_word_is_clipped_to_its_kept_part() -> None:
    # Hand-built timelines that do not come from the cuts: the only way to get a
    # partial overlap. Word [100, 200) with source [150, 250) removed.
    words = [W(0, "x", 100, 200), W(1, "y", 300, 400)]
    tail_cut = Timeline(kept=((0, 150), (250, 500)), offsets=(0, 150), total_ms=400)
    assert edited_words(words, tail_cut, []) == [ew(0, "x", 100, 150), ew(1, "y", 200, 300)]
    # [50, 150) removed: the head of the word is cut.
    head_cut = Timeline(kept=((0, 50), (150, 500)), offsets=(0, 50), total_ms=400)
    assert edited_words(words, head_cut, [])[0] == ew(0, "x", 50, 100)
    # [80, 220) removed: none of the word is kept, so it is dropped.
    all_cut = Timeline(kept=((0, 80), (220, 500)), offsets=(0, 80), total_ms=360)
    assert [w.index for w in edited_words(words, all_cut, [])] == [1]
    # A cut word stays dropped even if the timeline kept its audio.
    assert edited_words(words, compute_timeline([], 500, []), [WordCut(0, 1)]) == [ew(1, "y", 300, 400)]


def test_accepts_transcript_words() -> None:
    words = [TranscriptWord(index=0, text=" hi", start_ms=0, end_ms=50)]
    tl = compute_timeline([Word(0, 0, 50)], 60, [])
    assert edited_words(words, tl, []) == [ew(0, " hi", 0, 50)]


# build_cues -------------------------------------------------------------------------


def test_breaks_at_sentence_ends() -> None:
    words = [ew(0, "Hi", 0, 100), ew(1, "there.", 100, 300), ew(2, "Next", 300, 400), ew(3, "one?", 400, 500)]
    cues = build_cues(words)
    assert [(c.start_ms, c.end_ms, c.lines) for c in cues] == [
        (0, 300, ("Hi there.",)),
        (300, 500, ("Next one?",)),
    ]
    assert cues[0].word_indices == (0, 1)


def test_sentence_end_with_closing_quote() -> None:
    for end in ('"no."', "no.\u201d", "no?)", "well\u2026", "wait..."):
        assert len(build_cues([ew(0, end, 0, 100), ew(1, "Then", 100, 200)])) == 2, end
    for mid in ("Mr", "e.g", "3.5", "no,"):  # no sentence end: one cue
        assert len(build_cues([ew(0, mid, 0, 100), ew(1, "Then", 100, 200)])) == 1, mid


def test_breaks_at_long_pauses_only() -> None:
    words = [ew(0, "a", 0, 100), ew(1, "b", 1099, 1200), ew(2, "c", 2200, 2300)]
    cues = build_cues(words, min_gap_ms=1000)
    assert [c.lines for c in cues] == [("a b",), ("c",)]


def test_wraps_lines_and_breaks_at_the_line_limit() -> None:
    words = [ew(i, "word", i * 100, i * 100 + 90) for i in range(20)]  # "word" x 20
    cues = build_cues(words, max_chars=14, max_lines=2)
    # 14 chars: "word word word" per line, two lines per cue.
    assert cues[0].lines == ("word word word", "word word word")
    for c in cues:
        assert len(c.lines) <= 2 and all(len(line) <= 14 for line in c.lines)
    assert sum(len(c.word_indices) for c in cues) == 20


def test_breaks_at_max_duration_and_clamps_a_single_long_word() -> None:
    words = [ew(0, "a", 0, 3000), ew(1, "b", 3000, 6001), ew(2, "long", 6001, 20000)]
    cues = build_cues(words, max_duration_ms=6000)
    assert [(c.start_ms, c.end_ms) for c in cues] == [(0, 3000), (3000, 6001), (6001, 12001)]


def test_overlong_single_word_gets_its_own_line() -> None:
    cues = build_cues([ew(0, "x" * 50, 0, 100), ew(1, "y", 100, 200)], max_chars=42)
    assert cues[0].lines == ("x" * 50, "y")


def test_blank_and_zero_length_words_never_make_an_empty_cue() -> None:
    words = [ew(0, "  ", 0, 100), ew(1, "z", 5000, 5000), ew(2, "\n", 9000, 9500)]
    assert build_cues(words) == []
    # A zero-length word joins a cue that has duration.
    assert build_cues([ew(0, "a", 0, 0), ew(1, "b", 0, 100)])[0].lines == ("a b",)
    assert build_cues([]) == []


def test_whitespace_inside_words_is_collapsed() -> None:
    assert build_cues([ew(0, " New\nYork ", 0, 100)])[0].lines == ("New York",)


def test_rejects_bad_limits() -> None:
    with pytest.raises(ValueError):
        build_cues([], max_chars=0)
    with pytest.raises(ValueError):
        build_cues([], min_gap_ms=-1)


# to_webvtt / to_srt -----------------------------------------------------------------


def test_timestamps() -> None:
    assert vtt_timestamp(0) == "00:00:00.000"
    assert vtt_timestamp(3_723_456) == "01:02:03.456"
    assert srt_timestamp(3_723_456) == "01:02:03,456"
    assert vtt_timestamp(100 * 3_600_000) == "100:00:00.000"
    with pytest.raises(ValueError):
        vtt_timestamp(-1)


CUES = [
    Cue(0, 1500, ("Fish & chips", "<b>bold</b> -->"), (0,)),
    Cue(1500, 61_001, ("Second",), (1,)),
]


def test_to_webvtt() -> None:
    assert to_webvtt(CUES) == (
        "WEBVTT\n"
        "\n"
        "00:00:00.000 --> 00:00:01.500\n"
        "Fish &amp; chips\n"
        "&lt;b&gt;bold&lt;/b&gt; --&gt;\n"
        "\n"
        "00:00:01.500 --> 00:01:01.001\n"
        "Second\n"
    )
    assert to_webvtt([]) == "WEBVTT\n"


def test_to_srt() -> None:
    assert to_srt(CUES) == (
        "1\n"
        "00:00:00,000 --> 00:00:01,500\n"
        "Fish & chips\n"
        "\u2039b\u203abold\u2039/b\u203a --\u203a\n"
        "\n"
        "2\n"
        "00:00:01,500 --> 00:01:01,001\n"
        "Second\n"
    )
    assert to_srt([]) == ""


def test_writers_refuse_empty_cues() -> None:
    for bad in (Cue(0, 0, ("a",), ()), Cue(0, 10, (" ", ""), ())):
        with pytest.raises(ValueError):
            to_webvtt([bad])
        with pytest.raises(ValueError):
            to_srt([bad])


def test_newlines_inside_a_line_cannot_end_a_cue() -> None:
    out = to_webvtt([Cue(0, 10, ("a\n\nb",), ())])
    assert out.endswith("00:00:00.000 --> 00:00:00.010\na b\n")


# Properties over random transcripts and cuts ---------------------------------------

PUNCT = ["", "", "", ",", ".", "?", "!", "..."]


def random_case(rng: random.Random) -> tuple[list[W], int, list[Cut]]:
    n = rng.randint(0, 60)
    words: list[W] = []
    t = rng.randint(0, 500)
    for i in range(n):
        t += rng.choice([0, 0, rng.randint(1, 80), rng.randint(80, 2500)])
        length = rng.choice([0, rng.randint(1, 120), rng.randint(120, 900), rng.randint(5000, 9000)])
        text = f"w{i}x" * rng.choice([1, 1, 1, 3, 12]) + rng.choice(PUNCT)
        words.append(W(i, text, t, t + length))
        t += length
    duration = t + rng.randint(0, 1000)
    cuts: list[Cut] = []
    for _ in range(rng.randint(0, 8)):
        if rng.random() < 0.6:
            s = rng.randint(-2, n + 1)
            cuts.append(WordCut(s, s + rng.randint(-1, 6)))
        else:
            g = rng.randint(-1, n + 1)
            a = rng.randint(0, max(duration, 1))
            cuts.append(PauseCut(g, a, a + rng.randint(0, 3000)))
    return words, duration, cuts


@pytest.mark.parametrize("seed", range(300))
def test_properties_over_random_transcripts_and_cuts(seed: int) -> None:
    rng = random.Random(seed)
    words, duration, cuts = random_case(rng)
    tl = timeline_for(words, duration, cuts)
    cut = cut_word_indices(cuts, len(words))
    kept = edited_words(words, tl, cuts)

    # edited_words: exactly the uncut words, in order, inside the edit, full length,
    # never overlapping.
    assert [w.index for w in kept] == [w.index for w in words if w.index not in cut]
    for w in kept:
        assert 0 <= w.start_ms <= w.end_ms <= tl.total_ms
        src = words[w.index]
        assert w.end_ms - w.start_ms == src.end_ms - src.start_ms  # consistent timeline: no clipping
        assert tl.edited_to_source(w.start_ms) == src.start_ms or src.start_ms == src.end_ms
    for a, b in itertools.pairwise(kept):
        assert a.end_ms <= b.start_ms

    limits = {
        "max_chars": rng.choice([10, 20, 42]),
        "max_lines": rng.choice([1, 2, 3]),
        "max_duration_ms": rng.choice([1500, 6000]),
        "min_gap_ms": rng.choice([0, 300, 1000]),
    }
    cues = build_cues(kept, **limits)
    cut_texts = {words[i].text for i in cut}
    seen: list[int] = []
    for c in cues:
        # C5: no empty cue.
        assert c.end_ms > c.start_ms and c.lines and all(line.strip() for line in c.lines)
        # C4/C5: every cue inside the edit.
        assert 0 <= c.start_ms and c.end_ms <= tl.total_ms
        # Limits.
        assert c.end_ms - c.start_ms <= limits["max_duration_ms"]
        assert len(c.lines) <= limits["max_lines"]
        for line in c.lines:
            assert len(line) <= limits["max_chars"] or " " not in line
        # C4: no cue covers a cut word, by index and by text.
        assert not set(c.word_indices) & cut
        tokens = set(" ".join(c.lines).split(" "))
        assert not tokens & cut_texts
        seen.extend(c.word_indices)
    # C5: no overlap (cues may touch).
    for c1, c2 in itertools.pairwise(cues):
        assert c1.end_ms <= c2.start_ms
    # Every kept word with positive edited duration is shown, once, in order.
    must_show = [w.index for w in kept if w.end_ms > w.start_ms]
    assert seen == sorted(seen) and len(seen) == len(set(seen))
    assert set(must_show) <= set(seen)

    # The writers accept every cue and produce well-formed files.
    vtt = to_webvtt(cues)
    assert vtt.startswith("WEBVTT\n")
    assert len(re.findall(r"^\d\d+:\d\d:\d\d\.\d\d\d --> \d\d+:\d\d:\d\d\.\d\d\d$", vtt, re.M)) == len(cues)
    srt = to_srt(cues)
    assert len(re.findall(r"^\d\d+:\d\d:\d\d,\d\d\d --> \d\d+:\d\d:\d\d,\d\d\d$", srt, re.M)) == len(cues)
    # Blocks are separated by exactly one blank line, so a cue is never split.
    assert len([b for b in srt.split("\n\n") if b]) == len(cues)
