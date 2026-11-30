/** Render the whole app at a route, wired to MSW (via the api client) and a fake EventSource. */
import { render } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode, useLayoutEffect } from "react";
import { vi } from "vitest";
import { MemoryRouter, useLocation } from "react-router";

import { createApi } from "../../api/client";
import { TEST_ORIGIN } from "../../api/testing/contractHttp";
import { fakeEventSources } from "../../projects/live/fakeEventSource";
import { xhrPutPart } from "../../upload/putPart";
import { App } from "../App";
import type { Services } from "../services";

let currentPath = "";

function LocationProbe() {
  const location = useLocation();
  // A layout effect, so the path is current as soon as the navigation's commit is: a passive
  // effect can run after a test's waitFor has already read the old path (a flake under load).
  useLayoutEffect(() => {
    currentPath = location.pathname + location.search;
  }, [location]);
  return null;
}

/** The path the router is on right now. */
export function currentLocation(): string {
  return currentPath;
}

/** Renders under <StrictMode>, as main.tsx does, so double-run effects show up in tests. */
export function renderApp(route = "/", overrides: Partial<Services> = {}) {
  const sources = fakeEventSources();
  const abortUpload = vi.fn<Services["abortUpload"]>(() => Promise.resolve());
  const services: Services = {
    api: createApi({ baseUrl: TEST_ORIGIN }),
    createEventSource: sources.factory,
    putPart: xhrPutPart,
    abortUpload,
    upload: { backoff: { baseMs: 1, maxMs: 5, jitter: 0 } },
    ...overrides,
  };
  const user = userEvent.setup();
  const view = render(
    <StrictMode>
      <MemoryRouter initialEntries={[route]}>
        <LocationProbe />
        <App services={services} />
      </MemoryRouter>
    </StrictMode>,
  );
  return { ...view, user, services, sources, abortUpload };
}
