/**
 * Editor fixtures for every track's tests: a transcript with fillers (punctuation attached,
 * as Whisper writes them), multi-word fillers, long pauses and leading/trailing silence;
 * plus media and edit objects shaped like the api's.
 */
import { makeMedia, makeProject, makeTranscript, emptyEdit, STORAGE_ORIGIN } from "../../api/testing/fakeBackend";
import type { Edit, Media, Project, Transcript, TranscriptWord } from "../../api/types";
import type { Cut } from "../core/types";

/** A word, or a pause in ms before the next word. */
export type ScriptItem = string | { pause: number };

export interface BuildOptions {
  /** Silence before the first word (default 500). */
  leadMs?: number;
  /** Length of every word (default 300). */
  wordMs?: number;
  /** Gap between words unless a pause says otherwise (default 100). */
  gapMs?: number;
  /** Silence after the last word (default 1000). */
  tailMs?: number;
}

/** Turn a script into timed words. Returns the words and the media duration. */
export function buildWords(script: readonly ScriptItem[], options: BuildOptions = {}): { words: TranscriptWord[]; durationMs: number } {
  const { leadMs = 500, wordMs = 300, gapMs = 100, tailMs = 1000 } = options;
  const words: TranscriptWord[] = [];
  let t = leadMs;
  let pending: number | null = null;
  for (const item of script) {
    if (typeof item !== "string") {
      pending = item.pause;
      continue;
    }
    if (words.length > 0) t += pending ?? gapMs;
    else if (pending !== null) t += pending;
    pending = null;
    words.push({ index: words.length, text: item, start_ms: t, end_ms: t + wordMs, confidence: 0.9, speaker: null });
    t += wordMs;
  }
  return { words, durationMs: t + tailMs };
}

/**
 * The shared fixture script. Word indices (for assertions):
 *
 *   0 So,  1 um,  2 I  3 was,  4 like,  5 really  6 nervous.  7 You  8 know,  9 it  10 was
 *   11 my  12 first  13 talk.  [1500 ms pause]  14 Uh,  15 I  16 mean,  17 do  18 you
 *   19 know  20 how  21 it  22 feels?  [900 ms pause]  23 Hmm.  24 I  25 like  26 it  27 now.
 *
 * Fillers by the default rules: 1 "um," · 4 "like," (between commas) · 7-8 "You know,"
 * (set off) · 14 "Uh," · 15-16 "I mean," · 23 "Hmm.". Not fillers: 18-19 "you know" (no
 * punctuation: "do you know how") and 25 "like" (a verb).
 */
export const FIXTURE_SCRIPT: readonly ScriptItem[] = [
  "So,", "um,", "I", "was,", "like,", "really", "nervous.", "You", "know,", "it", "was", "my", "first", "talk.",
  { pause: 1500 },
  "Uh,", "I", "mean,", "do", "you", "know", "how", "it", "feels?",
  { pause: 900 },
  "Hmm.", "I", "like", "it", "now.",
];

/** The filler ranges FIXTURE_SCRIPT has under DEFAULT_FILLERS (half-open word ranges). */
export const FIXTURE_FILLERS: readonly { start: number; end: number }[] = [
  { start: 1, end: 2 }, // um,
  { start: 4, end: 5 }, // like,
  { start: 7, end: 9 }, // You know,
  { start: 14, end: 15 }, // Uh,
  { start: 15, end: 17 }, // I mean,
  { start: 23, end: 24 }, // Hmm.
];

/** The fixture's words (500 ms lead, 300 ms words, 100 ms gaps, 1000 ms tail). */
export const FIXTURE = buildWords(FIXTURE_SCRIPT);

export function fixtureTranscript(overrides: Partial<Transcript> = {}): Transcript {
  return makeTranscript({ words: FIXTURE.words, version: 1, ...overrides });
}

/** A SigV4-shaped presigned URL (signed at `signedAt`, valid for `expiresSeconds`). */
export function presignedUrl(path: string, signedAt = new Date("2026-11-30T12:00:00Z"), expiresSeconds = 3600): string {
  const iso = signedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return `${STORAGE_ORIGIN}${path}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=${iso}&X-Amz-Expires=${expiresSeconds}&X-Amz-Signature=abc`;
}

/** Ready media with playback and peaks URLs. `peaks_url` points at the fake backend's peaks route. */
export function fixtureMedia(overrides: Partial<Media> = {}): Media {
  const media = makeMedia({
    state: "ready",
    mime: "audio/mpeg",
    original_filename: "talk.mp3",
    duration_ms: FIXTURE.durationMs,
    has_video: false,
    sample_rate: 48000,
    ...overrides,
  });
  return {
    playback_url: presignedUrl(`/media/${media.id}`),
    peaks_url: presignedUrl(`/peaks/${media.id}`),
    ...media,
    ...overrides,
  };
}

export function fixtureEdit(projectId: string, cuts: Cut[] = [], revision = cuts.length > 0 ? 1 : 0): Edit {
  if (revision === 0) return emptyEdit(projectId);
  return { project_id: projectId, revision, cuts, base_transcript_version: 1, transcript_id: null };
}

export function fixtureProject(overrides: Partial<Project> = {}): Project {
  return makeProject({ title: "Conference talk", media_state: "ready", ...overrides });
}
