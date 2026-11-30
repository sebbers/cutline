/** Render the whole app at a route, wired to MSW (via the api client) and a fake EventSource. */
import { render } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useEffect } from "react";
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
  useEffect(() => {
    currentPath = location.pathname + location.search;
  }, [location]);
  return null;
}

/** The path the router is on right now. */
export function currentLocation(): string {
  return currentPath;
}

export function renderApp(route = "/", overrides: Partial<Services> = {}) {
  const sources = fakeEventSources();
  const services: Services = {
    api: createApi({ baseUrl: TEST_ORIGIN }),
    createEventSource: sources.factory,
    putPart: xhrPutPart,
    upload: { backoff: { baseMs: 1, maxMs: 5, jitter: 0 } },
    ...overrides,
  };
  const user = userEvent.setup();
  const view = render(
    <MemoryRouter initialEntries={[route]}>
      <LocationProbe />
      <App services={services} />
    </MemoryRouter>,
  );
  return { ...view, user, services, sources };
}
