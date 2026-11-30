/**
 * Build an editor store (and optionally a fake clock attached to it) from the fixture, for
 * unit tests that don't need the api.
 *
 *   const { store, clock } = createTestStore({ cuts: [{ kind: "words", start_word: 1, end_word: 2 }] });
 */
import type { Media, Transcript } from "../../api/types";
import { createEditorStore, type EditorStore } from "../core/store";
import type { Cut } from "../core/types";
import { createFakeClock, type FakeClock } from "./fakeClock";
import { buildWords, fixtureEdit, fixtureMedia, fixtureTranscript, type ScriptItem } from "./fixtures";

export interface TestStoreOptions {
  /** Words to use instead of FIXTURE_SCRIPT. */
  script?: readonly ScriptItem[];
  cuts?: Cut[];
  revision?: number;
  media?: Partial<Media>;
  transcript?: Partial<Transcript>;
}

export function createTestStore(options: TestStoreOptions = {}): {
  store: EditorStore;
  clock: FakeClock;
  media: Media;
  transcript: Transcript;
} {
  const built = options.script ? buildWords(options.script) : null;
  const transcript = fixtureTranscript({
    ...(built ? { words: built.words } : {}),
    ...options.transcript,
  });
  const media = fixtureMedia({ ...(built ? { duration_ms: built.durationMs } : {}), ...options.media });
  const edit = fixtureEdit(media.project_id, options.cuts ?? [], options.revision);
  const store = createEditorStore({ media, transcript, edit });
  const clock = createFakeClock();
  store.attachClock(clock);
  return { store, clock, media, transcript };
}
