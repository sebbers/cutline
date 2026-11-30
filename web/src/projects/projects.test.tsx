// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw/http";
import { afterEach, describe, expect, it } from "vitest";

import { TEST_ORIGIN, contractHttp, errorBody } from "../api/testing/contractHttp";
import { makeProject } from "../api/testing/fakeBackend";
import { setupFakeBackend } from "../api/testing/server";
import { currentLocation, renderApp } from "../app/testing/renderApp";

const fake = setupFakeBackend();

afterEach(cleanup);

function list() {
  return screen.getByRole("list", { name: "Your projects" });
}

describe("projects list", () => {
  it("shows a loading state, then the projects with their media state", async () => {
    fake.reset({
      projects: [
        makeProject({ title: "Interview", media_state: "transcribing" }),
        makeProject({ title: "Keynote", media_state: "ready" }),
      ],
    });
    renderApp("/");
    expect(await screen.findByText("Loading projects")).toBeTruthy();
    await screen.findByRole("link", { name: "Interview" });
    const rows = within(list()).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0] as HTMLElement).getByText("Transcribing")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("Ready")).toBeTruthy();
  });

  it("shows the empty state, whose button focuses the title field", async () => {
    fake.reset({ projects: [] });
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "Create your first project" }));
    expect(document.activeElement).toBe(screen.getByLabelText("New project title"));
  });

  it("shows an error with a retry that recovers", async () => {
    const state = fake.reset({ projects: [makeProject({ title: "Back again" })] });
    let failures = 1;
    fake.server.use(
      contractHttp("get", "/v1/projects", ({ reply }) => {
        if (failures > 0) {
          failures -= 1;
          return reply(501, errorBody("internal", "Database unavailable"));
        }
        return reply(200, { items: state.projects, next_cursor: null });
      }),
    );
    const { user } = renderApp("/");
    expect(await screen.findByRole("heading", { name: "Couldn't load your projects" })).toBeTruthy();
    expect(screen.getByText("Database unavailable")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "Back again" })).toBeTruthy();
  });

  it("loads the next page with the cursor", async () => {
    const first = makeProject({ title: "Newest" });
    const older = makeProject({ title: "Oldest" });
    fake.reset();
    fake.server.use(
      contractHttp("get", "/v1/projects", ({ request, reply }) =>
        new URL(request.url).searchParams.get("cursor") === "c2"
          ? reply(200, { items: [older], next_cursor: null })
          : reply(200, { items: [first], next_cursor: "c2" }),
      ),
    );
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByRole("link", { name: "Oldest" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});

describe("projects CRUD", () => {
  it("creates a project and opens it", async () => {
    const state = fake.reset({ projects: [] });
    const { user } = renderApp("/");
    await user.type(await screen.findByLabelText("New project title"), "  Season finale  ");
    await user.click(screen.getByRole("button", { name: "New project" }));
    expect(await screen.findByRole("heading", { name: "Season finale" })).toBeTruthy();
    expect(state.projects.map((p) => p.title)).toEqual(["Season finale"]);
    expect(currentLocation()).toBe(`/projects/${state.projects[0]?.id ?? ""}`);
    expect(screen.getByRole("heading", { name: "Add a recording" })).toBeTruthy();
  });

  it("won't create a project without a title", async () => {
    const state = fake.reset({ projects: [] });
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "New project" }));
    expect(screen.getByRole("alert").textContent).toBe("Give the project a title.");
    expect(state.projects).toHaveLength(0);
  });

  it("renames a project inline with Enter, and Escape cancels", async () => {
    const project = makeProject({ title: "Draft" });
    const state = fake.reset({ projects: [project] });
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "Rename Draft" }));
    const input = screen.getByLabelText("Project title");
    await user.clear(input);
    await user.type(input, "Ignored{Escape}");
    expect(screen.queryByLabelText("Project title")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename Draft" }));

    await user.click(screen.getByRole("button", { name: "Rename Draft" }));
    await user.clear(screen.getByLabelText("Project title"));
    await user.type(screen.getByLabelText("Project title"), "Final cut{Enter}");
    expect(await screen.findByRole("link", { name: "Final cut" })).toBeTruthy();
    expect(state.projects[0]?.title).toBe("Final cut");
  });

  it("deletes a project after confirming, and Keep backs out", async () => {
    const state = fake.reset({ projects: [makeProject({ title: "Keep me" }), makeProject({ title: "Old take" })] });
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "Delete Old take" }));
    const confirm = screen.getByRole("group", { name: "Delete “Old take” and its media?" });
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "Delete" }));
    await user.click(within(confirm).getByRole("button", { name: "Keep" }));
    expect(state.projects).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Delete Old take" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Old take" })).toBeNull();
    });
    expect(state.projects.map((p) => p.title)).toEqual(["Keep me"]);
  });

  it("moves focus to the next row after a delete, and to the create field after the last", async () => {
    fake.reset({ projects: [makeProject({ title: "First" }), makeProject({ title: "Second" })] });
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "Delete First" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("link", { name: "Second" }));
    });
    await user.click(screen.getByRole("button", { name: "Delete Second" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("New project title"));
    });
  });

  it("links a rename error to its input", async () => {
    fake.reset({ projects: [makeProject({ title: "Draft" })] });
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "Rename Draft" }));
    await user.clear(screen.getByLabelText("Project title"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    const input = screen.getByLabelText("Project title");
    const describedBy = input.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toBe("A title can't be empty.");
  });

  it("shows the server's message when a delete fails", async () => {
    const project = makeProject({ title: "Gone" });
    fake.reset({ projects: [project] });
    fake.server.use(
      http.delete(`${TEST_ORIGIN}/v1/projects/:id`, () =>
        HttpResponse.json(errorBody("not_found", "That project no longer exists."), { status: 404 }),
      ),
    );
    const { user } = renderApp("/");
    await user.click(await screen.findByRole("button", { name: "Delete Gone" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That project no longer exists.");
  });
});

describe("focus on navigation", () => {
  it("moves focus to the main heading after a route change", async () => {
    const project = makeProject({ title: "Season two" });
    fake.reset({ projects: [project] });
    const { user } = renderApp("/");
    const projectsHeading = await screen.findByRole("heading", { name: "Projects" });
    expect(document.activeElement).toBe(projectsHeading);
    await user.click(await screen.findByRole("link", { name: "Season two" }));
    const heading = await screen.findByRole("heading", { level: 1, name: "Season two" });
    expect(document.activeElement).toBe(heading);
  });
});

describe("project page", () => {
  it("shows not found for an unknown project", async () => {
    fake.reset();
    renderApp("/projects/00000000-0000-4000-8000-ffffffffffff");
    expect(await screen.findByRole("heading", { name: "Project not found" })).toBeTruthy();
  });
});
