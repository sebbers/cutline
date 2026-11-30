// @vitest-environment jsdom
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw/http";
import { afterEach, describe, expect, it } from "vitest";

import { TEST_ORIGIN, errorBody } from "../api/testing/contractHttp";
import { GOOD_TOKEN, makeProject } from "../api/testing/fakeBackend";
import { setupFakeBackend } from "../api/testing/server";
import { currentLocation, renderApp } from "../app/testing/renderApp";

const fake = setupFakeBackend();

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("signed-out redirect", () => {
  it("sends a signed-out visitor from / to /signin", async () => {
    fake.reset({ signedIn: false });
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(currentLocation()).toBe("/signin");
  });

  it("keeps the page they wanted in ?next", async () => {
    fake.reset({ signedIn: false });
    renderApp("/projects/abc");
    await screen.findByRole("heading", { name: "Sign in" });
    expect(currentLocation()).toBe("/signin?next=%2Fprojects%2Fabc");
  });

  it("signs out on a 401 from any call mid-session", async () => {
    const state = fake.reset({ projects: [makeProject({ title: "Pod 1" })] });
    const { user } = renderApp("/");
    await screen.findByRole("link", { name: "Pod 1" });
    state.signedIn = false; // the session expires on the server
    await user.click(screen.getByRole("button", { name: "Rename Pod 1" }));
    await user.clear(screen.getByLabelText("Project title"));
    await user.type(screen.getByLabelText("Project title"), "Pod 2{Enter}");
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
  });

  it("offers a retry when the api can't be reached", async () => {
    fake.reset();
    fake.server.use(http.get(`${TEST_ORIGIN}/v1/auth/me`, () => Response.error()));
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "Can't reach Cutline" })).toBeTruthy();
  });
});

describe("sign in", () => {
  it("requests a magic link and shows 'check your email'", async () => {
    const state = fake.reset({ signedIn: false });
    const { user } = renderApp("/signin?next=%2Fprojects%2Fp1");
    await user.type(await screen.findByLabelText("Email"), "ada@example.com");
    await user.click(screen.getByRole("button", { name: "Email me a sign-in link" }));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeTruthy();
    expect(screen.getByText("ada@example.com")).toBeTruthy();
    expect(state.magicLinkEmails).toEqual(["ada@example.com"]);
    expect(localStorage.getItem("cutline.returnTo")).toBe("/projects/p1");
  });

  it("asks for an email before sending anything", async () => {
    const state = fake.reset({ signedIn: false });
    const { user } = renderApp("/signin");
    await user.click(await screen.findByRole("button", { name: "Email me a sign-in link" }));
    expect(screen.getByRole("alert").textContent).toBe("Enter your email address.");
    expect(state.magicLinkEmails).toEqual([]);
  });

  it("sends a signed-in user on from /signin", async () => {
    fake.reset();
    renderApp("/signin");
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeTruthy();
  });
});

describe("verify", () => {
  it("exchanges the token exactly once under StrictMode, then lands on the projects list", async () => {
    const state = fake.reset({ signedIn: false });
    renderApp(`/auth/verify?token=${GOOD_TOKEN}`);
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeTruthy();
    expect(currentLocation()).toBe("/");
    expect(state.calls.get("POST /v1/auth/verify")).toBe(1);
    expect(state.validTokens.has(GOOD_TOKEN)).toBe(false);
    expect(screen.getByText("ada@example.com")).toBeTruthy();
  });

  it("isn't undone by a slow session probe that answers 401 after verify", async () => {
    fake.reset({ signedIn: false });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered = 0;
    fake.server.use(
      http.get(`${TEST_ORIGIN}/v1/auth/me`, async () => {
        await held;
        answered += 1;
        return HttpResponse.json(errorBody("unauthorized", "Sign in"), { status: 401 });
      }),
    );
    renderApp(`/auth/verify?token=${GOOD_TOKEN}`);
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeTruthy(); // verify won
    release(); // now the stale probe answers 401
    await waitFor(() => {
      expect(answered).toBeGreaterThan(0);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "Projects" })).toBeTruthy();
    expect(currentLocation()).toBe("/");
  });

  it("returns to the page remembered at sign-in", async () => {
    const project = makeProject({ title: "Episode 12" });
    fake.reset({ signedIn: false, projects: [project] });
    localStorage.setItem("cutline.returnTo", `/projects/${project.id}`);
    renderApp(`/auth/verify?token=${GOOD_TOKEN}`);
    expect(await screen.findByRole("heading", { name: "Episode 12" })).toBeTruthy();
  });

  it("explains an expired or used link", async () => {
    const state = fake.reset({ signedIn: false });
    renderApp("/auth/verify?token=stale-token-0123456789");
    expect(await screen.findByText("This sign-in link has expired or was already used.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Get a new link" })).toBeTruthy();
    expect(state.calls.get("POST /v1/auth/verify")).toBe(1);
  });

  it.each(["short", "has spaces in it 0123456789", "<script>0123456789abc"])(
    "gives a malformed or short token (%j) the same copy, without calling the api",
    async (token) => {
      const state = fake.reset({ signedIn: false });
      renderApp(`/auth/verify?token=${encodeURIComponent(token)}`);
      expect(await screen.findByText("This sign-in link has expired or was already used.")).toBeTruthy();
      expect(state.calls.get("POST /v1/auth/verify")).toBeUndefined();
    },
  );

  it("gives a token the server calls malformed (422) the same copy", async () => {
    fake.reset({ signedIn: false });
    fake.server.use(
      http.post(`${TEST_ORIGIN}/v1/auth/verify`, () =>
        HttpResponse.json({ detail: [{ loc: ["body", "token"], msg: "bad", type: "x" }] }, { status: 422 }),
      ),
    );
    renderApp(`/auth/verify?token=${GOOD_TOKEN}`);
    expect(await screen.findByText("This sign-in link has expired or was already used.")).toBeTruthy();
  });

  it("explains a link without a token", async () => {
    fake.reset({ signedIn: false });
    renderApp("/auth/verify");
    expect(await screen.findByText("This sign-in link is incomplete.")).toBeTruthy();
  });
});

describe("sign out", () => {
  it("ends the session and returns to sign-in", async () => {
    const state = fake.reset();
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => {
      expect(currentLocation()).toBe("/signin");
    });
    expect(state.signedIn).toBe(false);
  });
});
