/**
 * The transcript's static layout: paragraph blocks, pause markers and filler marks. It
 * depends only on the words (never on the cuts), so it is computed once per transcript.
 *
 * Paragraph rule (break before word i, i > 0, when any holds):
 * 1. the silence before it is at least PARAGRAPH_PAUSE_MS (a long pause is a new thought);
 * 2. the speaker changes (both words have a speaker and they differ);
 * 3. the previous word ends a sentence and the paragraph already has PARAGRAPH_SOFT_WORDS;
 * 4. the paragraph has PARAGRAPH_MAX_WORDS (unpunctuated speech still gets broken up).
 *
 * Gap lengths come from the timeline module's `gapBounds`; nothing here maps times.
 */
import type { TranscriptWord } from "../../api/types";
import { gapBounds } from "../../timeline/timeline";
import { findFillers } from "../core/fillers";

export const PARAGRAPH_PAUSE_MS = 1500;
export const PARAGRAPH_SOFT_WORDS = 60;
export const PARAGRAPH_MAX_WORDS = 150;
/** Gaps between words at least this long get an inline pause marker. */
export const PAUSE_MARKER_MS = 500;

/** A paragraph: words `[start, end)`. Gap g (the silence before word g) belongs to the block holding word g. */
export interface Block {
  readonly index: number;
  readonly start: number;
  readonly end: number;
  /** Characters in the block, for the height estimate of an unmounted block. */
  readonly chars: number;
}

export interface Layout {
  readonly blocks: readonly Block[];
  /** Block index of each word. */
  readonly blockOf: Uint32Array;
  /** Per gap g in 1..n-1: its length in ms if it gets a pause marker, else 0. */
  readonly pauseMs: Uint32Array;
  /** 1 if the word is part of a filler (core `findFillers`). */
  readonly fillerMask: Uint8Array;
}

const SENTENCE_END = /[.?!…]["'”’)\]]*$/u;

export function endsSentence(text: string): boolean {
  return SENTENCE_END.test(text.trim());
}

export function buildLayout(words: readonly TranscriptWord[], durationMs: number): Layout {
  const n = words.length;
  const pauseMs = new Uint32Array(n + 1);
  const blockOf = new Uint32Array(n);
  const blocks: Block[] = [];
  let start = 0;
  let chars = 0;
  for (let i = 0; i < n; i += 1) {
    const w = words[i] as TranscriptWord;
    if (i > 0) {
      const prev = words[i - 1] as TranscriptWord;
      const [a, b] = gapBounds(words, durationMs, i);
      const gap = Math.max(0, b - a);
      if (gap >= PAUSE_MARKER_MS) pauseMs[i] = gap;
      const size = i - start;
      const speakerChange = w.speaker !== null && prev.speaker !== null && w.speaker !== prev.speaker;
      if (
        gap >= PARAGRAPH_PAUSE_MS ||
        speakerChange ||
        (size >= PARAGRAPH_SOFT_WORDS && endsSentence(prev.text)) ||
        size >= PARAGRAPH_MAX_WORDS
      ) {
        blocks.push({ index: blocks.length, start, end: i, chars });
        start = i;
        chars = 0;
      }
    }
    blockOf[i] = blocks.length;
    chars += w.text.length + 1;
  }
  if (n > 0) blocks.push({ index: blocks.length, start, end: n, chars });

  const fillerMask = new Uint8Array(n);
  for (const m of findFillers(words)) fillerMask.fill(1, m.start, m.end);
  return { blocks, blockOf, pauseMs, fillerMask };
}

/** The sentence holding word i, as a half-open range (for double-click). */
export function sentenceAt(words: readonly Pick<TranscriptWord, "text">[], i: number): { start: number; end: number } {
  let start = i;
  while (start > 0 && !endsSentence((words[start - 1] as Pick<TranscriptWord, "text">).text)) start -= 1;
  let end = i;
  while (end < words.length - 1 && !endsSentence((words[end] as Pick<TranscriptWord, "text">).text)) end += 1;
  return { start, end: end + 1 };
}
