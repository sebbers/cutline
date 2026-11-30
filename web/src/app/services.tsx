/**
 * Everything the UI talks to the outside world through, in one context so tests can swap
 * in MSW-backed api calls, a fake EventSource and fast timings.
 */
import { createContext, useContext, type ReactNode } from "react";

import { createApi, type Api } from "../api/client";
import type { BackoffOptions } from "../upload/plan";
import { xhrPutPart, type PutPart } from "../upload/putPart";
import type { AbortUpload } from "../upload/uploadMedia";
import { browserEventSource, type EventSourceFactory } from "../projects/live/mediaFeed";

export interface Services {
  api: Api;
  createEventSource: EventSourceFactory;
  putPart: PutPart;
  /** Drops an unfinished upload on the server so the project can take a new one. */
  abortUpload: AbortUpload;
  upload?: { concurrency?: number; retries?: number; backoff?: BackoffOptions };
  feed?: { staleMs?: number; pollMs?: number; reconnectMs?: number };
}

/**
 * MERGE: the abort-upload endpoint isn't in this branch's contract yet. At the merge, replace
 * this stub with a call through the generated client (see the Track D report).
 */
export const noopAbortUpload: AbortUpload = () => Promise.resolve();

export function createBrowserServices(): Services {
  return {
    api: createApi(),
    createEventSource: browserEventSource,
    putPart: xhrPutPart,
    abortUpload: noopAbortUpload,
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
