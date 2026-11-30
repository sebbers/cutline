/**
 * Seed the MSW fake backend (web/src/api/testing/fakeBackend.ts) with a project whose media
 * is ready: transcript, optional saved edit, and a peaks file.
 *
 *   const fake = setupFakeBackend();
 *   const { project, media } = seedEditorProject(fake.reset());
 *   renderApp(`/projects/${project.id}`);
 */
import type { FakeState } from "../../api/testing/fakeBackend";
import type { Edit, Media, Project, Transcript } from "../../api/types";
import type { Cut } from "../core/types";
import { fixtureEdit, fixtureMedia, fixtureProject, fixtureTranscript, FIXTURE } from "./fixtures";
import { buildPeaksBuffer } from "./peaks";

export interface SeedOptions {
  project?: Partial<Project>;
  media?: Partial<Media>;
  cuts?: Cut[];
  /** Saved revision for `cuts` (default 1 when there are cuts). */
  revision?: number;
  /** Serve a peaks file (default true). */
  peaks?: boolean;
}

export function seedEditorProject(
  state: FakeState,
  options: SeedOptions = {},
): { project: Project; media: Media; transcript: Transcript; edit: Edit | null } {
  const project = fixtureProject(options.project);
  const media = fixtureMedia({ project_id: project.id, ...options.media });
  project.media_id = media.id;
  project.media_state = media.state;
  const transcript = fixtureTranscript({ media_id: media.id });
  state.projects.push(project);
  state.media.set(media.id, media);
  state.transcripts.set(media.id, transcript);
  let edit: Edit | null = null;
  if (options.cuts !== undefined && options.cuts.length > 0) {
    edit = { ...fixtureEdit(project.id, options.cuts, options.revision ?? 1), transcript_id: transcript.id };
    state.edits.set(project.id, edit);
  }
  if (options.peaks !== false) state.peaks.set(media.id, buildPeaksBuffer({ durationMs: FIXTURE.durationMs }));
  return { project, media, transcript, edit };
}
