/**
 * Everything the UI talks to the outside world through, in one context so tests can swap
 * in MSW-backed api calls, a fake EventSource and fast timings.
 */
import { createContext, useContext, type ReactNode } from "react";

import { createApi, type Api } from "../api/client";
import { ApiError } from "../api/errors";
import type { BackoffOptions } from "../upload/plan";
import { xhrPutPart, type PutPart } from "../upload/putPart";
import type { AbortUpload } from "../upload/uploadMedia";
import { browserEventSource, type EventSourceFactory } from "../projects/live/mediaFeed";
import type { PlaybackClock } from "../editor/core/clock";
import type { PlayerClockOptions } from "../editor/player";

export interface Services {
  api: Api;
  createEventSource: EventSourceFactory;
  putPart: PutPart;
  /** Drops an unfinished upload on the server so the project can take a new one. */
  abortUpload: AbortUpload;
  upload?: { concurrency?: number; retries?: number; backoff?: BackoffOptions };
  feed?: { staleMs?: number; pollMs?: number; reconnectMs?: number };
  /** Editor overrides for tests (a fake clock, a short autosave debounce). */
  editor?: EditorServices;
}

export interface EditorServices {
  /** Defaults to the player's createPlayerClock. */
  createClock?: (options: PlayerClockOptions) => PlaybackClock;
  autosaveDebounceMs?: number;
}

/**
 * DELETE /v1/media/{id}/upload through the generated client. A 404 means the media is
 * already gone (aborted from another tab, or the project was deleted), which is the
 * outcome we wanted, so it counts as success.
 */
export function apiAbortUpload(api: Api): AbortUpload {
  return async (mediaId) => {
    try {
      await api.abortUpload(mediaId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return;
      throw error;
    }
  };
}

export function createBrowserServices(): Services {
  const api = createApi();
  return {
    api,
    createEventSource: browserEventSource,
    putPart: xhrPutPart,
    abortUpload: apiAbortUpload(api),
  };
}

const ServicesContext = createContext<Services | null>(null);

export function ServicesProvider({ services, children }: { services: Services; children: ReactNode }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (services === null) throw new Error("useServices needs a <ServicesProvider>");
  return services;
}
