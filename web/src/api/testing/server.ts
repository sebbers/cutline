/** Start an MSW server around a test file, with the fake backend's handlers. */
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll } from "vitest";

import { createFakeBackend, type FakeState } from "./fakeBackend";

export function setupFakeBackend(initial: Partial<FakeState> = {}) {
  const server = setupServer();
  const box: { backend: ReturnType<typeof createFakeBackend> } = { backend: createFakeBackend(initial) };

  beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" });
  });
  afterEach(() => {
    server.resetHandlers();
  });
  afterAll(() => {
    server.close();
  });

  return {
    server,
    /** Call at the start of each test for a fresh backend; returns its state. */
    reset(next: Partial<FakeState> = {}): FakeState {
      box.backend = createFakeBackend({ ...initial, ...next });
      server.resetHandlers(...box.backend.handlers);
      return box.backend.state;
    },
    /** Save an edit as if from another tab (bumps the revision), for 409 tests. */
    saveAsAnotherTab(...args: Parameters<ReturnType<typeof createFakeBackend>["saveAsAnotherTab"]>) {
      return box.backend.saveAsAnotherTab(...args);
    },
  };
}
