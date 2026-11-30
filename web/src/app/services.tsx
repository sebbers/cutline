/**
 * Everything the UI talks to the outside world through, in one context so tests can swap
 * in MSW-backed api calls, a fake EventSource and fast timings.
 */
import { createContext, useContext, type ReactNode } from "react";

import { createApi, type Api } from "../api/client";
import type { BackoffOptions } from "../upload/plan";
import { xhrPutPart, type PutPart } from "../upload/putPart";
import { browserEventSource, type EventSourceFactory } from "../projects/live/mediaFeed";

export interface Services {
  api: Api;
  createEventSource: EventSourceFactory;
  putPart: PutPart;
  upload?: { concurrency?: number; retries?: number; backoff?: BackoffOptions };
  feed?: { staleMs?: number; pollMs?: number; reconnectMs?: number };
}

export function createBrowserServices(): Services {
  return { api: createApi(), createEventSource: browserEventSource, putPart: xhrPutPart };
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
