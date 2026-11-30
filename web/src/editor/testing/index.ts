/** Test helpers for the editor tracks. Import from tests only. */
export { seedEditorProject, type SeedOptions } from "./backend";
export { createFakeClock, FakeClock, type ClockCall } from "./fakeClock";
export {
  buildWords,
  FIXTURE,
  FIXTURE_FILLERS,
  FIXTURE_SCRIPT,
  fixtureEdit,
  fixtureMedia,
  fixtureProject,
  fixtureTranscript,
  presignedUrl,
  type BuildOptions,
  type ScriptItem,
} from "./fixtures";
export { buildPeaksBuffer, PEAKS_HEADER_BYTES, type PeaksSpec } from "./peaks";
export { createTestStore, type TestStoreOptions } from "./storeFactory";
