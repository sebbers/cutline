/**
 * The fake backend's export and share routes (test-only). Mirrors the api's rules:
 * - create: the revision must be saved, the media ready, an mp4 needs video (409s); an
 *   identical export that is queued, rendering or ready is returned instead of a new one;
 * - download: 409 unless ready;
 * - share link: 409 unless the export is ready and in the project; revoked and unknown
 *   tokens are both 404 on the public route.
 * Tests move an export along with `setExportState` (and send the matching events).
 */
import type { PublicShare } from "../client";
import type { Edit, Export, ShareLink } from "../types";
import { contractHttp, errorBody } from "./contractHttp";
import type { FakeState } from "./fakeBackend";

export const SHARE_ORIGIN = "https://cutline.test";
export const EXPORT_STORAGE_ORIGIN = "https://storage.test";

interface Helpers {
  count: (key: string) => void;
  projectEdit: (projectId: string) => Edit;
  uuid: () => string;
  now: () => string;
}

const REUSABLE: ReadonlySet<Export["state"]> = new Set(["queued", "rendering", "ready"]);

export function exportMediaUrl(exportId: string, format: Export["format"]): string {
  return `${EXPORT_STORAGE_ORIGIN}/exports/${exportId}/media.${format}`;
}

/** Move an export to a new state (as the worker would), filling the file facts when ready. */
export function setExportState(state: FakeState, exportId: string, next: Export["state"], at?: string): Export {
  const index = state.exports.findIndex((e) => e.id === exportId);
  const current = state.exports[index];
  if (current === undefined) throw new Error(`no export ${exportId}`);
  const ready = next === "ready";
  const updated: Export = {
    ...current,
    state: next,
    updated_at: at ?? new Date(Date.parse(current.updated_at) + 1000).toISOString(),
    ...(ready
      ? {
          duration_ms: 61_000,
          size_bytes: 2_000_000,
          ...(current.format === "mp4" ? { width: 1920, height: 1080 } : {}),
        }
      : {}),
    ...(next === "failed" ? { error: "The render failed" } : {}),
  };
  state.exports[index] = updated;
  return updated;
}

export function exportHandlers(state: FakeState, { count, projectEdit, uuid, now }: Helpers) {
  const unauthorized = () => errorBody("unauthorized", "Sign in to continue.");
  const notFound = () => errorBody("not_found", "Not found.");
  const project = (id: string) => state.projects.find((p) => p.id === id);

  return [
    contractHttp("get", "/v1/projects/{project_id}/exports", ({ params, reply }) => {
      count("GET /v1/projects/{project_id}/exports");
      if (!state.signedIn) return reply(401, unauthorized());
      if (!project(params.project_id)) return reply(404, notFound());
      return reply(200, { items: state.exports.filter((e) => e.project_id === params.project_id) });
    }),
    contractHttp("post", "/v1/projects/{project_id}/exports", ({ params, body, reply }) => {
      count("POST /v1/projects/{project_id}/exports");
      state.exportRequests.push(body);
      if (!state.signedIn) return reply(401, unauthorized());
      const p = project(params.project_id);
      if (!p) return reply(404, notFound());
      if (body.revision > projectEdit(p.id).revision) {
        return reply(409, errorBody("no_such_revision", `This project has no saved revision ${body.revision}`));
      }
      const media = p.media_id ? state.media.get(p.media_id) : undefined;
      if (media?.state !== "ready") return reply(409, errorBody("media_not_ready", "The media isn't ready"));
      if (body.format === "mp4" && media.has_video !== true) {
        return reply(409, errorBody("no_video", "This media has no video; export an m4a instead"));
      }
      const captions = body.captions;
      const aspect = body.aspect;
      const existing = state.exports.find(
        (e) =>
          e.project_id === p.id &&
          e.revision === body.revision &&
          e.format === body.format &&
          e.captions === captions &&
          e.aspect === aspect &&
          REUSABLE.has(e.state),
      );
      if (existing) return reply(201, existing);
      const job = { id: uuid(), kind: "export" as const, state: "queued" as const };
      state.jobs.set(job.id, {
        ...job,
        attempts: 0,
        max_attempts: 3,
        project_id: p.id,
        created_at: now(),
        updated_at: now(),
      });
      const created: Export = {
        id: uuid(),
        project_id: p.id,
        revision: body.revision,
        format: body.format,
        captions,
        aspect,
        state: "queued",
        job_id: job.id,
        created_at: now(),
        updated_at: now(),
      };
      state.exports.unshift(created);
      return reply(201, created);
    }),
    contractHttp("get", "/v1/exports/{export_id}", ({ params, reply }) => {
      count("GET /v1/exports/{export_id}");
      if (!state.signedIn) return reply(401, unauthorized());
      const found = state.exports.find((e) => e.id === params.export_id);
      return found ? reply(200, found) : reply(404, notFound());
    }),
    contractHttp("get", "/v1/exports/{export_id}/download", ({ params, reply }) => {
      count("GET /v1/exports/{export_id}/download");
      if (!state.signedIn) return reply(401, unauthorized());
      const found = state.exports.find((e) => e.id === params.export_id);
      if (!found) return reply(404, notFound());
      if (found.state !== "ready") return reply(409, errorBody("export_not_ready", "The export is not ready"));
      const sidecar = found.captions === "vtt" || found.captions === "srt" ? found.captions : null;
      return reply(200, {
        media_url: exportMediaUrl(found.id, found.format),
        captions_url: sidecar === null ? null : `${EXPORT_STORAGE_ORIGIN}/exports/${found.id}/captions.${sidecar}`,
        expires_at: "2099-01-01T00:00:00Z",
      });
    }),

    contractHttp("get", "/v1/projects/{project_id}/share-links", ({ params, reply }) => {
      count("GET /v1/projects/{project_id}/share-links");
      if (!state.signedIn) return reply(401, unauthorized());
      if (!project(params.project_id)) return reply(404, notFound());
      return reply(200, { items: state.shareLinks.filter((l) => l.project_id === params.project_id) });
    }),
    contractHttp("post", "/v1/projects/{project_id}/share-links", ({ params, body, reply }) => {
      count("POST /v1/projects/{project_id}/share-links");
      if (!state.signedIn) return reply(401, unauthorized());
      if (!project(params.project_id)) return reply(404, notFound());
      const found = state.exports.find((e) => e.id === body.export_id && e.project_id === params.project_id);
      if (!found) return reply(409, errorBody("export_not_in_project", "That export is not one of this project's"));
      if (found.state !== "ready") return reply(409, errorBody("export_not_ready", "The export is not ready"));
      const token = `tok-${uuid()}-${"x".repeat(8)}`;
      const link: ShareLink = {
        id: uuid(),
        project_id: params.project_id,
        export_id: found.id,
        revision: found.revision,
        token,
        url: `${SHARE_ORIGIN}/s/${token}`,
        created_at: now(),
        revoked_at: null,
      };
      state.shareLinks.unshift(link);
      return reply(201, link);
    }),
    contractHttp("post", "/v1/share-links/{share_link_id}/revoke", ({ params, reply }) => {
      count("POST /v1/share-links/{share_link_id}/revoke");
      if (!state.signedIn) return reply(401, unauthorized());
      const index = state.shareLinks.findIndex((l) => l.id === params.share_link_id);
      const link = state.shareLinks[index];
      if (link === undefined) return reply(404, notFound());
      const revoked: ShareLink = { ...link, revoked_at: link.revoked_at ?? now() };
      state.shareLinks[index] = revoked;
      return reply(200, revoked);
    }),

    contractHttp("get", "/v1/public/share/{token}", ({ params, reply }) => {
      count("GET /v1/public/share/{token}");
      // Like the api's path check: a token can't be shorter than 16 characters.
      if (params.token.length < 16) {
        return reply(422, {
          detail: [{ loc: ["path", "token"], msg: "String should have at least 16 characters", type: "string_too_short" }],
        });
      }
      const share: PublicShare | undefined = state.publicShares.get(params.token);
      const revoked = state.shareLinks.some((l) => l.token === params.token && l.revoked_at != null);
      if (share === undefined || revoked) return reply(404, errorBody("not_found", "Share link not found"));
      return reply(200, share);
    }),
  ];
}
