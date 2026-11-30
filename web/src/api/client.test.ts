import { http, HttpResponse } from "msw/http";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createApi } from "./client";
import { ApiError, NetworkError, UnauthorizedError, describeError, toApiError } from "./errors";
import { TEST_ORIGIN, contractHttp, errorBody } from "./testing/contractHttp";
import { makeProject, makeUser } from "./testing/fakeBackend";

const server = setupServer();
beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => {
  server.close();
});

describe("api client", () => {
  it("sends cookies with every request", async () => {
    // Checked at the fetch boundary: MSW rebuilds the Request and drops `credentials`.
    const realFetch = globalThis.fetch;
    const seen: RequestCredentials[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (input instanceof Request) seen.push(input.credentials);
      return realFetch(input, init);
    });
    server.use(contractHttp("get", "/v1/auth/me", ({ reply }) => reply(200, makeUser())));
    try {
      await createApi({ baseUrl: TEST_ORIGIN }).me();
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual(["include"]);
  });

  it("sends typed bodies and path params", async () => {
    const project = makeProject({ title: "Renamed" });
    let body: unknown;
    let id = "";
    server.use(
      contractHttp("patch", "/v1/projects/{project_id}", ({ params, body: b, reply }) => {
        id = params.project_id;
        body = b;
        return reply(200, project);
      }),
    );
    const result = await createApi({ baseUrl: TEST_ORIGIN }).renameProject(project.id, "Renamed");
    expect(id).toBe(project.id);
    expect(body).toEqual({ title: "Renamed" });
    expect(result).toEqual(project);
  });

  it("passes the cursor as a query parameter", async () => {
    let cursor: string | null = null;
    server.use(
      contractHttp("get", "/v1/projects", ({ request, reply }) => {
        cursor = new URL(request.url).searchParams.get("cursor");
        return reply(200, { items: [], next_cursor: null });
      }),
    );
    await createApi({ baseUrl: TEST_ORIGIN }).listProjects("abc");
    expect(cursor).toBe("abc");
  });

  it("resolves a 204 delete", async () => {
    server.use(contractHttp("delete", "/v1/projects/{project_id}", ({ reply }) => reply(204)));
    await expect(createApi({ baseUrl: TEST_ORIGIN }).deleteProject("p")).resolves.toBeUndefined();
  });

  it("maps the shared error body to a typed ApiError", async () => {
    server.use(contractHttp("get", "/v1/projects/{project_id}", ({ reply }) => reply(404, errorBody("not_found", "No such project"))));
    const error = await createApi({ baseUrl: TEST_ORIGIN })
      .getProject("x")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: "not_found", message: "No such project" });
  });

  it("turns a 401 into UnauthorizedError and calls onUnauthorized", async () => {
    const onUnauthorized = vi.fn();
    server.use(contractHttp("get", "/v1/projects", ({ reply }) => reply(401, errorBody("unauthorized", "Sign in"))));
    await expect(createApi({ baseUrl: TEST_ORIGIN, onUnauthorized }).listProjects()).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("doesn't fire onUnauthorized for the session probe", async () => {
    const onUnauthorized = vi.fn();
    server.use(contractHttp("get", "/v1/auth/me", ({ reply }) => reply(401, errorBody("unauthorized", "Sign in"))));
    await expect(createApi({ baseUrl: TEST_ORIGIN, onUnauthorized }).me()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("throws NetworkError when there is no answer", async () => {
    server.use(http.get(`${TEST_ORIGIN}/v1/auth/me`, () => HttpResponse.error()));
    await expect(createApi({ baseUrl: TEST_ORIGIN }).me()).rejects.toBeInstanceOf(NetworkError);
  });

  it("rethrows an abort as-is", async () => {
    let release: () => void = () => undefined;
    server.use(
      contractHttp("get", "/v1/auth/me", async ({ reply }) => {
        // Held open until the test ends, so only the abort can settle the call.
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return reply(200, makeUser());
      }),
    );
    const controller = new AbortController();
    const promise = createApi({ baseUrl: TEST_ORIGIN }).me({ signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    release();
  });
});

describe("toApiError", () => {
  it("reads FastAPI's 422 validation detail", () => {
    const error = toApiError(422, { detail: [{ loc: ["body", "email"], msg: "value is not a valid email address", type: "x" }] });
    expect(error).toMatchObject({ code: "validation_error", message: "value is not a valid email address" });
  });

  it("falls back to a status message for a body without the shared shape", () => {
    expect(toApiError(413, "")).toMatchObject({ code: "http_413", message: "That file is larger than the upload limit." });
    expect(toApiError(418, undefined).message).toBe("The request failed (HTTP 418).");
  });

  it("describes unknown errors generically", () => {
    expect(describeError(new TypeError("x is undefined"))).toBe("Something went wrong. Try again.");
  });
});
