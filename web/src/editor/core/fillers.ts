/**
 * The filler-word matcher: a pure function from words to the word ranges that are fillers.
 * `cutFillers` uses it, and Phase 4's MCP evals reuse it, so it has no editor dependencies.
 *
 * Whisper attaches punctuation to word text ("um,", "So,", "know?"), so matching always goes
 * through `normalizeWordText`. The punctuation still matters for context: "like" is a filler
 * only between commas ("it was, like, fine"), and "you know" / "i mean" only when set off by
 * punctuation ("you know, it" or "fine, you know."), so "do you know him" is never cut.
 */

/** A word as the matcher needs it: the raw text, punctuation included. */
export interface MatchWord {
  text: string;
}

/** Half-open word-index range `[start, end)`. */
export interface FillerMatch {
  start: number;
  end: number;
  /** The normalized phrase that matched, e.g. "um" or "you know". */
  phrase: string;
}

/**
 * When a filler phrase counts:
 * - `always`: every occurrence ("um", "uh").
 * - `between-commas`: the previous word ends with a comma and the phrase's last word does too
 *   ("was, like, really").
 * - `set-off`: the phrase's last word ends with a comma ("you know, it"), or it ends with
 *   terminal punctuation and starts a clause (first word, or the previous word ends with
 *   punctuation): "fine, you know." but not "do you know?".
 */
export type FillerContext = "always" | "between-commas" | "set-off";

export interface FillerRule {
  /** One or more words, matched after normalization ("you know"). */
  phrase: string;
  context?: FillerContext;
}

/** A filler given as a plain string matches `always`. */
export type FillerSpec = string | FillerRule;

export const DEFAULT_FILLERS: readonly FillerRule[] = [
  { phrase: "um", context: "always" },
  { phrase: "uh", context: "always" },
  { phrase: "erm", context: "always" },
  { phrase: "hmm", context: "always" },
  { phrase: "you know", context: "set-off" },
  { phrase: "i mean", context: "set-off" },
  { phrase: "like", context: "between-commas" },
];

const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/**
 * Lowercase, trim, and strip punctuation from both ends ("So," → "so", "“Um…”" → "um").
 * Inner punctuation stays ("don't", "co-op").
 */
export function normalizeWordText(text: string): string {
  return text.trim().toLowerCase().replace(EDGE_PUNCTUATION, "");
}

/**
 * The key a word is compared on: normalized, with runs of one repeated letter collapsed,
 * so elongated fillers match ("ummm" → "um", "hmmm" → "hm", "uhh" → "uh").
 */
function matchKey(text: string): string {
  return normalizeWordText(text).replace(/(\p{L})\1+/gu, "$1");
}

const TRAILING = /[^\p{L}\p{N}]+$/u;

function trailingPunctuation(text: string): string {
  return TRAILING.exec(text.trim())?.[0] ?? "";
}

const endsWithComma = (text: string): boolean => /[,;]/.test(trailingPunctuation(text));
const endsWithTerminal = (text: string): boolean => /[.?!…]/.test(trailingPunctuation(text));
const endsWithAny = (text: string): boolean => /[,;:.?!…—–-]/.test(trailingPunctuation(text));

interface CompiledRule {
  keys: string[];
  phrase: string;
  context: FillerContext;
}

function compile(fillers: readonly FillerSpec[]): CompiledRule[] {
  const rules: CompiledRule[] = [];
  for (const spec of fillers) {
    const rule: FillerRule = typeof spec === "string" ? { phrase: spec } : spec;
    const parts = rule.phrase.split(/\s+/).map(normalizeWordText).filter((p) => p !== "");
    if (parts.length === 0) continue;
    rules.push({ keys: parts.map(matchKey), phrase: parts.join(" "), context: rule.context ?? "always" });
  }
  // Longest phrase first, so "you know" wins over a hypothetical "you".
  return rules.sort((a, b) => b.keys.length - a.keys.length);
}

function contextHolds(rule: CompiledRule, words: readonly MatchWord[], start: number, end: number): boolean {
  const last = (words[end - 1] as MatchWord).text;
  const prev = start > 0 ? (words[start - 1] as MatchWord).text : null;
  switch (rule.context) {
    case "always":
      return true;
    case "between-commas":
      return prev !== null && endsWithComma(prev) && endsWithComma(last);
    case "set-off":
      return endsWithComma(last) || (endsWithTerminal(last) && (prev === null || endsWithAny(prev)));
  }
}

/**
 * Every filler occurrence in `words`, left to right, non-overlapping, as half-open ranges of
 * word indices (positions in `words`). Defaults to DEFAULT_FILLERS.
 */
export function findFillers(words: readonly MatchWord[], fillers: readonly FillerSpec[] = DEFAULT_FILLERS): FillerMatch[] {
  const rules = compile(fillers);
  const keys = words.map((w) => matchKey(w.text));
  const out: FillerMatch[] = [];
  let i = 0;
  while (i < words.length) {
    const hit = rules.find(
      (rule) =>
        i + rule.keys.length <= words.length &&
        rule.keys.every((k, j) => keys[i + j] === k) &&
        contextHolds(rule, words, i, i + rule.keys.length),
    );
    if (hit) {
      out.push({ start: i, end: i + hit.keys.length, phrase: hit.phrase });
      i += hit.keys.length;
    } else {
      i += 1;
    }
  }
  return out;
}
