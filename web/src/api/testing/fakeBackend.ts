/**
 * An in-memory api for tests: the auth, projects, media, jobs and upload routes the web
 * shell uses, the transcript and edit routes the editor uses (with the C6 revision check
 * and its 409), plus a fake object store for the presigned part PUTs and peaks files.
 * Every api handler is typed against the contract through `contractHttp`.
 */
import { http, HttpResponse } from "msw/http";

import type { PublicShare } from "../client";
import type { Edit, EditSaveRequest, Export, ExportCreate, Job, Media, Project, ShareLink, Transcript, User } from "../types";
import { contractHttp, errorBody, serverError } from "./contractHttp";
import { exportHandlers } from "./fakeExports";

export const STORAGE_ORIGIN = "https://storage.test";
/** A token shaped like a real one (the verify page refuses anything under 16 characters). */
export const GOOD_TOKEN = "good-token-0123456789abcdef";

let counter = 0;
function uuid(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, "0")}`;
}

const NOW = "2026-11-29T12:00:00Z";

export function makeUser(overrides: Partial<User> = {}): User {
  return { id: uuid(), email: "ada@example.com", created_at: NOW, ...overrides };
}

export function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: uuid(),
    title: "Untitled",
    created_at: NOW,
    updated_at: NOW,
    media_id: null,
    media_state: null,
    ...overrides,
  };
}

export function makeMedia(overrides: Partial<Media> = {}): Media {
  return {
    id: uuid(),
    project_id: uuid(),
    mime: "audio/mpeg",
    original_filename: "episode.mp3",
    size_bytes: 1000,
    state: "uploaded",
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

export function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: uuid(),
    kind: "probe",
    state: "queued",
    attempts: 0,
    max_attempts: 3,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

export function makeTranscript(overrides: Partial<Transcript> = {}): Transcript {
  return {
    id: uuid(),
    media_id: uuid(),
    model: "small.en",
    language: "en",
    version: 1,
    created_at: NOW,
    words: [],
    ...overrides,
  };
}

/** The edit GET returns before the first save. */
export function emptyEdit(projectId: string): Edit {
  return { project_id: projectId, revision: 0, cuts: [], base_transcript_version: null, transcript_id: null };
}

export interface FakeUpload {
  mediaId: string;
  projectId: string;
  size: number;
  partSize: number;
  partCount: number;
  /** part number → number of PUT attempts seen */
  attempts: Map<number, number>;
  /** part number → bytes received in the last successful PUT */
  received: Map<number, number>;
  /** part number → every URL a PUT was sent to, in order */
  putUrls: Map<number, string[]>;
  completedWith?: { etag: string; part_number: number }[];
}

export interface FakeState {
  signedIn: boolean;
  user: User;
  /** The tokens verify accepts (each one works once). */
  validTokens: Set<string>;
  magicLinkEmails: string[];
  projects: Project[];
  media: Map<string, Media>;
  jobs: Map<string, Job>;
  uploads: Map<string, FakeUpload>;
  /** Media whose project has saved edits: the api refuses to abort (or replace) them. */
  mediaWithEdits: Set<string>;
  partSize: number;
  /** part number → how many of its PUTs should fail before one succeeds */
  failPart: Map<number, number>;
  /** part number → the status those failures answer with (default 500) */
  failStatus: Map<number, number>;
  /** Delay before each part PUT answers, in ms (lets cancel tests catch requests in flight). */
  partDelayMs: number;
  /** part number → delay for that part, overriding partDelayMs */
  partDelay: Map<number, number>;
  /** part number → how many of its PUTs never answer (until the client gives up) */
  hangPart: Map<number, number>;
  /** part number → how many part-URL requests including it should fail with a 500 */
  failUrls: Map<number, number>;
  /** expires_at sent with part URLs */
  urlExpiresAt: string;
  /** Called as each part PUT arrives. */
  onPut?: (partNumber: number, attempt: number) => void;
  /** Count of requests per "METHOD path-template" for assertions. */
  calls: Map<string, number>;
  /** media id → its latest transcript (GET /transcript is a 404 no_transcript without one). */
  transcripts: Map<string, Transcript>;
  /** project id → its current edit (absent: revision 0, no cuts). */
  edits: Map<string, Edit>;
  /** Every PUT /edit body, in arrival order (including rejected ones). */
  editSaves: EditSaveRequest[];
  /** Delay before each PUT /edit answers, in ms. */
  saveDelayMs: number;
  /** How many of the next PUT /edit requests fail with a 503. */
  failSaves: number;
  /** media id → peaks file bytes, served at `${STORAGE_ORIGIN}/peaks/<media id>`. */
  peaks: Map<string, ArrayBuffer>;
  /** Every export, newest first (see fakeExports.ts). */
  exports: Export[];
  /** Every POST /exports body, in arrival order (including refused ones). */
  exportRequests: ExportCreate[];
  /** Every share link, newest first. */
  shareLinks: ShareLink[];
  /** token → what GET /v1/public/share/{token} answers while its link is not revoked. */
  publicShares: Map<string, PublicShare>;
}

/** Resolve after `ms`, or as soon as the request is aborted. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export function createFakeBackend(initial: Partial<FakeState> = {}) {
  const state: FakeState = {
    signedIn: true,
    user: makeUser(),
    validTokens: new Set([GOOD_TOKEN]),
    magicLinkEmails: [],
    projects: [],
    media: new Map(),
    jobs: new Map(),
    uploads: new Map(),
    mediaWithEdits: new Set(),
    partSize: 8 * 1024 * 1024,
    failPart: new Map(),
    failStatus: new Map(),
    partDelayMs: 0,
    partDelay: new Map(),
    hangPart: new Map(),
    failUrls: new Map(),
    urlExpiresAt: "2099-01-01T00:00:00Z",
    calls: new Map(),
    transcripts: new Map(),
    edits: new Map(),
    editSaves: [],
    saveDelayMs: 0,
    failSaves: 0,
    peaks: new Map(),
    exports: [],
    exportRequests: [],
    shareLinks: [],
    publicShares: new Map(),
    ...initial,
  };

  const projectEdit = (projectId: string): Edit => state.edits.get(projectId) ?? emptyEdit(projectId);

  /**
   * Save like the api would, as if from another tab: bumps the revision and returns the new
   * edit. Tests use it to set up a 409.
   */
  const saveAsAnotherTab = (projectId: string, cuts: Edit["cuts"]): Edit => {
    const current = projectEdit(projectId);
    const project = state.projects.find((p) => p.id === projectId);
    const transcript = project?.media_id ? state.transcripts.get(project.media_id) : undefined;
    const next: Edit = {
      project_id: projectId,
      revision: current.revision + 1,
      cuts,
      base_transcript_version: transcript?.version ?? 1,
      transcript_id: transcript?.id ?? null,
      created_at: NOW,
    };
    state.edits.set(projectId, next);
    return next;
  };

  let urlSeq = 0;
  /** An upload takes parts and complete only while its media is still uploading. */
  const uploadOpen = (upload: FakeUpload) =>
    state.media.get(upload.mediaId)?.state === "uploading" && upload.completedWith === undefined;
  /** Decrement a per-part counter; true if it was positive. */
  const take = (counter: Map<number, number>, key: number) => {
    const left = counter.get(key) ?? 0;
    if (left <= 0) return false;
    counter.set(key, left - 1);
    return true;
  };

  const count = (key: string) => state.calls.set(key, (state.calls.get(key) ?? 0) + 1);
  const unauthorized = () => errorBody("unauthorized", "Sign in to continue.");
  const notFound = () => errorBody("not_found", "Not found.");
  const notUploading = () => errorBody("not_uploading", "The upload is not in progress");

  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "PUT",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "ETag",
  };

  const handlers = [
    contractHttp("get", "/v1/auth/me", ({ reply }) => {
      count("GET /v1/auth/me");
      return state.signedIn ? reply(200, state.user) : reply(401, unauthorized());
    }),
    contractHttp("post", "/v1/auth/magic-link", ({ body, reply }) => {
      state.magicLinkEmails.push(body.email);
      return reply(202, { ok: true });
    }),
    contractHttp("post", "/v1/auth/verify", ({ body, reply }) => {
      count("POST /v1/auth/verify");
      if (!state.validTokens.delete(body.token)) {
        return reply(400, errorBody("invalid_token", "This sign-in link is invalid, used or expired"));
      }
      state.signedIn = true;
      return reply(200, { user: state.user, expires_at: "2026-12-29T12:00:00Z" });
    }),
    // Like the api: logout always answers 200 and clears the session, signed in or not.
    contractHttp("post", "/v1/auth/logout", ({ reply }) => {
      count("POST /v1/auth/logout");
      state.signedIn = false;
      return reply(200, { ok: true });
    }),

    contractHttp("get", "/v1/projects", ({ reply }) => {
      count("GET /v1/projects");
      if (!state.signedIn) return reply(401, unauthorized());
      return reply(200, { items: [...state.projects], next_cursor: null });
    }),
    contractHttp("post", "/v1/projects", ({ body, reply }) => {
      if (!state.signedIn) return reply(401, unauthorized());
      const project = makeProject({ title: body.title });
      state.projects.unshift(project);
      return reply(201, project);
    }),
    contractHttp("get", "/v1/projects/{project_id}", ({ params, reply }) => {
      if (!state.signedIn) return reply(401, unauthorized());
      const project = state.projects.find((p) => p.id === params.project_id);
      return project ? reply(200, project) : reply(404, notFound());
    }),
    contractHttp("patch", "/v1/projects/{project_id}", ({ params, body, reply }) => {
      if (!state.signedIn) return reply(401, unauthorized());
      const project = state.projects.find((p) => p.id === params.project_id);
      if (!project) return reply(404, notFound());
      if (typeof body.title === "string") project.title = body.title;
      return reply(200, project);
    }),
    contractHttp("delete", "/v1/projects/{project_id}", ({ params, reply }) => {
      if (!state.signedIn) return reply(401, unauthorized());
      const before = state.projects.length;
      state.projects = state.projects.filter((p) => p.id !== params.project_id);
      return state.projects.length < before ? reply(204) : reply(404, notFound());
    }),

    contractHttp("get", "/v1/media/{media_id}", ({ params, reply }) => {
      count("GET /v1/media/{media_id}");
      if (!state.signedIn) return reply(401, unauthorized());
      const media = state.media.get(params.media_id);
      return media ? reply(200, media) : reply(404, notFound());
    }),
    contractHttp("get", "/v1/media/{media_id}/transcript", ({ params, reply }) => {
      count("GET /v1/media/{media_id}/transcript");
      if (!state.signedIn) return reply(401, unauthorized());
      if (!state.media.has(params.media_id)) return reply(404, notFound());
      const transcript = state.transcripts.get(params.media_id);
      return transcript
        ? reply(200, transcript)
        : reply(404, errorBody("no_transcript", "This media has no transcript yet"));
    }),

    contractHttp("get", "/v1/projects/{project_id}/edit", ({ params, reply }) => {
      count("GET /v1/projects/{project_id}/edit");
      if (!state.signedIn) return reply(401, unauthorized());
      if (!state.projects.some((p) => p.id === params.project_id)) return reply(404, notFound());
      return reply(200, projectEdit(params.project_id));
    }),
    // Like the api: base_revision must be the current revision (else 409 with the current
    // edit, C6), and base_transcript_version must be the project's transcript.
    contractHttp("put", "/v1/projects/{project_id}/edit", async ({ request, params, body, reply }) => {
      count("PUT /v1/projects/{project_id}/edit");
      state.editSaves.push(body);
      if (state.saveDelayMs > 0) await wait(state.saveDelayMs, request.signal);
      if (!state.signedIn) return reply(401, unauthorized());
      const project = state.projects.find((p) => p.id === params.project_id);
      if (!project) return reply(404, notFound());
      if (state.failSaves > 0) {
        state.failSaves -= 1;
        return serverError(503, "Database unavailable");
      }
      const current = projectEdit(project.id);
      if (body.base_revision !== current.revision) {
        return reply(409, {
          error: { code: "stale_revision", message: `The edit is at revision ${current.revision}` },
          current,
        });
      }
      const transcript = project.media_id ? state.transcripts.get(project.media_id) : undefined;
      if (transcript?.version !== body.base_transcript_version) {
        return reply(400, errorBody("invalid_transcript_version", "No such transcript version"));
      }
      const next: Edit = {
        project_id: project.id,
        revision: current.revision + 1,
        cuts: body.cuts,
        base_transcript_version: body.base_transcript_version,
        transcript_id: transcript.id,
        created_at: NOW,
      };
      state.edits.set(project.id, next);
      return reply(200, next);
    }),

    contractHttp("get", "/v1/jobs/{job_id}", ({ params, reply }) => {
      count("GET /v1/jobs/{job_id}");
      if (!state.signedIn) return reply(401, unauthorized());
      const job = state.jobs.get(params.job_id);
      return job ? reply(200, job) : reply(404, notFound());
    }),

    contractHttp("post", "/v1/projects/{project_id}/media", ({ params, body, reply }) => {
      if (!state.signedIn) return reply(401, unauthorized());
      const project = state.projects.find((p) => p.id === params.project_id);
      if (!project) return reply(404, notFound());
      if (project.media_id) return reply(409, errorBody("media_exists", "This project already has media"));
      const media = makeMedia({
        project_id: project.id,
        mime: body.mime,
        original_filename: body.filename,
        size_bytes: body.size_bytes,
        state: "uploading",
      });
      state.media.set(media.id, media);
      project.media_id = media.id;
      project.media_state = "uploading";
      const partCount = Math.max(1, Math.ceil(body.size_bytes / state.partSize));
      state.uploads.set(media.id, {
        mediaId: media.id,
        projectId: project.id,
        size: body.size_bytes,
        partSize: state.partSize,
        partCount,
        attempts: new Map(),
        received: new Map(),
        putUrls: new Map(),
      });
      return reply(201, {
        media_id: media.id,
        upload_id: `upload-${media.id}`,
        part_count: partCount,
        part_size_bytes: state.partSize,
        expires_at: "2026-11-29T13:00:00Z",
      });
    }),
    contractHttp("post", "/v1/media/{media_id}/upload/parts", ({ params, body, reply }) => {
      count("POST /v1/media/{media_id}/upload/parts");
      if (!state.signedIn) return reply(401, unauthorized());
      const upload = state.uploads.get(params.media_id);
      if (!upload) return reply(404, notFound());
      if (!uploadOpen(upload)) return reply(409, notUploading());
      if (body.part_numbers.some((n) => take(state.failUrls, n))) {
        return serverError(500, "Signing failed");
      }
      return reply(200, {
        expires_at: state.urlExpiresAt,
        parts: body.part_numbers.map((n) => {
          urlSeq += 1; // every URL is unique, like a fresh signature
          return { part_number: n, url: `${STORAGE_ORIGIN}/bucket/${params.media_id}?partNumber=${n}&sig=${urlSeq}` };
        }),
      });
    }),
    contractHttp("post", "/v1/media/{media_id}/upload/complete", ({ params, body, reply }) => {
      count("POST /v1/media/{media_id}/upload/complete");
      if (!state.signedIn) return reply(401, unauthorized());
      const upload = state.uploads.get(params.media_id);
      const media = state.media.get(params.media_id);
      if (!upload || !media) return reply(404, notFound());
      if (!uploadOpen(upload)) return reply(409, notUploading());
      upload.completedWith = body.parts;
      media.state = "uploaded";
      const project = state.projects.find((p) => p.id === upload.projectId);
      if (project) project.media_state = "uploaded";
      const job = makeJob({ kind: "probe", project_id: upload.projectId });
      state.jobs.set(job.id, job);
      return reply(200, { job_id: job.id, media });
    }),

    // Like the api: uploading or failed media (the fake has no completion claims) is
    // removed with its upload, so the project can start a new one; anything else is a 409.
    contractHttp("delete", "/v1/media/{media_id}/upload", ({ params, reply }) => {
      count("DELETE /v1/media/{media_id}/upload");
      if (!state.signedIn) return reply(401, unauthorized());
      const media = state.media.get(params.media_id);
      if (!media) return reply(404, notFound());
      if (media.state !== "uploading" && media.state !== "failed") {
        return reply(409, errorBody("upload_finished", `The upload has finished (media is ${media.state})`));
      }
      if (state.mediaWithEdits.has(media.id)) {
        return reply(409, errorBody("media_has_edits", "This project has saved edits; create a new project instead"));
      }
      state.media.delete(media.id);
      state.uploads.delete(media.id);
      const project = state.projects.find((p) => p.media_id === media.id);
      if (project) {
        project.media_id = null;
        project.media_state = null;
      }
      return reply(204);
    }),

    // Peaks files (media.peaks_url points here in editor tests).
    http.get(`${STORAGE_ORIGIN}/peaks/:mediaId`, ({ params }) => {
      const bytes = state.peaks.get(String(params.mediaId));
      return bytes
        ? new HttpResponse(bytes, { status: 200, headers: { "Content-Type": "application/octet-stream" } })
        : new HttpResponse(null, { status: 404 });
    }),

    ...exportHandlers(state, { count, projectEdit, uuid, now: () => NOW }),

    // The object store: presigned part PUTs, with the CORS rules the real bucket needs
    // (allow the app's origin, allow PUT, expose ETag). ETag is quoted, as S3 sends it.
    http.options(`${STORAGE_ORIGIN}/bucket/:mediaId`, () => new HttpResponse(null, { status: 204, headers: cors })),
    http.put(`${STORAGE_ORIGIN}/bucket/:mediaId`, async ({ request, params }) => {
      const url = new URL(request.url);
      const partNumber = Number(url.searchParams.get("partNumber"));
      const mediaId = String(params.mediaId);
      const upload = state.uploads.get(mediaId);
      if (!upload) return new HttpResponse(null, { status: 404, headers: cors });
      const attempt = (upload.attempts.get(partNumber) ?? 0) + 1;
      upload.attempts.set(partNumber, attempt);
      upload.putUrls.set(partNumber, [...(upload.putUrls.get(partNumber) ?? []), request.url]);
      state.onPut?.(partNumber, attempt);
      const bytes = (await request.arrayBuffer()).byteLength;
      if (take(state.hangPart, partNumber)) {
        // Never answers; the client's stall watchdog has to give up. Capped so tests can't leak.
        await wait(10_000, request.signal);
        return new HttpResponse(null, { status: 504, headers: cors });
      }
      const delay = state.partDelay.get(partNumber) ?? state.partDelayMs;
      if (delay > 0) await wait(delay, request.signal);
      if (take(state.failPart, partNumber)) {
        const status = state.failStatus.get(partNumber) ?? 500;
        return new HttpResponse(status === 403 ? "SignatureDoesNotMatch" : "InternalError", { status, headers: cors });
      }
      upload.received.set(partNumber, bytes);
      return new HttpResponse(null, {
        status: 200,
        headers: { ...cors, ETag: `"etag-${partNumber}"` },
      });
    }),
  ];

  return { state, handlers, saveAsAnotherTab };
}
