/**
 * The typed api client. Every call goes through openapi-fetch with the paths generated
 * from contracts/openapi.json, so a path, a parameter or a body that drifts from the
 * contract fails `tsc`.
 *
 * - Cookies travel with every request (`credentials: "include"`).
 * - A non-2xx answer throws an ApiError (UnauthorizedError for 401) built from the
 *   shared error body; a request that gets no answer throws NetworkError.
 * - Every 401 (except from the `me` probe) also calls `onUnauthorized`, which the auth
 *   layer uses to sign the user out.
 */
import createClient from "openapi-fetch";

import { NetworkError, toApiError } from "./errors";
import type {
  components,
  Job,
  Media,
  Project,
  paths,
  User,
} from "./types";

type Schemas = components["schemas"];
export type ProjectList = Schemas["ProjectList"];
export type SessionResponse = Schemas["SessionResponse"];
export type UploadInitRequest = Schemas["UploadInitRequest"];
export type UploadInitResponse = Schemas["UploadInitResponse"];
export type UploadMime = UploadInitRequest["mime"];
export type PartUrl = Schemas["PartUrl"];
export type PartUrlsResponse = Schemas["PartUrlsResponse"];
export type CompletedPart = Schemas["CompletedPart"];
export type UploadCompleteResponse = Schemas["UploadCompleteResponse"];
export type MediaState = Media["state"];

export interface ApiOptions {
  /** Origin of the api. Empty in the browser (same origin through the Vite proxy or the api itself). */
  baseUrl?: string;
  /** Called on every 401, before the UnauthorizedError is thrown. */
  onUnauthorized?: () => void;
}

export interface CallOptions {
  signal?: AbortSignal;
}

interface RawResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

export function createApi(options: ApiOptions = {}) {
  const baseUrl = options.baseUrl ?? (typeof window === "undefined" ? "" : window.location.origin);
  let onUnauthorized = options.onUnauthorized;

  const client = createClient<paths>({
    baseUrl,
    credentials: "include",
    // Resolve fetch on every call so test interceptors installed later still apply.
    fetch: (request: Request) => globalThis.fetch(request),
  });

  async function call<T>(run: () => Promise<RawResult<T>>, notifyUnauthorized = true): Promise<T> {
    let result: RawResult<T>;
    try {
      result = await run();
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      throw new NetworkError("Can't reach Cutline. Check your connection and try again.");
    }
    const { response } = result;
    if (!response.ok) {
      const error = toApiError(response.status, result.error);
      if (response.status === 401 && notifyUnauthorized) onUnauthorized?.();
      throw error;
    }
    return result.data as T;
  }

  const init = (opts?: CallOptions) => (opts?.signal ? { signal: opts.signal } : {});

  return {
    /** Replace the 401 callback (the auth provider sets it once it mounts). */
    setOnUnauthorized(callback: (() => void) | undefined) {
      onUnauthorized = callback;
    },

    // Auth
    /** The session probe. Its 401 is an answer ("signed out"), so it doesn't fire onUnauthorized. */
    me: (opts?: CallOptions): Promise<User> => call(() => client.GET("/v1/auth/me", init(opts)), false),
    requestMagicLink: (email: string): Promise<unknown> =>
      call(() => client.POST("/v1/auth/magic-link", { body: { email } })),
    verify: (token: string): Promise<SessionResponse> =>
      call(() => client.POST("/v1/auth/verify", { body: { token } })),
    logout: (): Promise<unknown> => call(() => client.POST("/v1/auth/logout")),

    // Projects
    listProjects: (cursor?: string, opts?: CallOptions): Promise<ProjectList> =>
      call(() =>
        client.GET("/v1/projects", {
          ...init(opts),
          params: { query: cursor === undefined ? {} : { cursor } },
        }),
      ),
    createProject: (title: string): Promise<Project> =>
      call(() => client.POST("/v1/projects", { body: { title } })),
    getProject: (projectId: string, opts?: CallOptions): Promise<Project> =>
      call(() =>
        client.GET("/v1/projects/{project_id}", {
          ...init(opts),
          params: { path: { project_id: projectId } },
        }),
      ),
    renameProject: (projectId: string, title: string): Promise<Project> =>
      call(() =>
        client.PATCH("/v1/projects/{project_id}", {
          params: { path: { project_id: projectId } },
          body: { title },
        }),
      ),
    deleteProject: async (projectId: string): Promise<void> => {
      await call(() =>
        client.DELETE("/v1/projects/{project_id}", { params: { path: { project_id: projectId } } }),
      );
    },

    // Media and jobs
    getMedia: (mediaId: string, opts?: CallOptions): Promise<Media> =>
      call(() =>
        client.GET("/v1/media/{media_id}", { ...init(opts), params: { path: { media_id: mediaId } } }),
      ),
    getJob: (jobId: string, opts?: CallOptions): Promise<Job> =>
      call(() => client.GET("/v1/jobs/{job_id}", { ...init(opts), params: { path: { job_id: jobId } } })),

    // Upload
    initUpload: (projectId: string, body: UploadInitRequest, opts?: CallOptions): Promise<UploadInitResponse> =>
      call(() =>
        client.POST("/v1/projects/{project_id}/media", {
          ...init(opts),
          params: { path: { project_id: projectId } },
          body,
        }),
      ),
    partUrls: (mediaId: string, partNumbers: number[], opts?: CallOptions): Promise<PartUrlsResponse> =>
      call(() =>
        client.POST("/v1/media/{media_id}/upload/parts", {
          ...init(opts),
          params: { path: { media_id: mediaId } },
          body: { part_numbers: partNumbers },
        }),
      ),
    completeUpload: (mediaId: string, parts: CompletedPart[], opts?: CallOptions): Promise<UploadCompleteResponse> =>
      call(() =>
        client.POST("/v1/media/{media_id}/upload/complete", {
          ...init(opts),
          params: { path: { media_id: mediaId } },
          body: { parts },
        }),
      ),
    /** DELETE /v1/media/{id}/upload: abort an unfinished upload and free the project. */
    abortUpload: async (mediaId: string, opts?: CallOptions): Promise<void> => {
      await call(() =>
        client.DELETE("/v1/media/{media_id}/upload", { ...init(opts), params: { path: { media_id: mediaId } } }),
      );
    },
  };
}

export type Api = ReturnType<typeof createApi>;
