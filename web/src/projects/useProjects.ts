import { useCallback, useEffect, useState } from "react";

import { describeError } from "../api/errors";
import type { Project } from "../api/types";
import { useServices } from "../app/services";

export type ProjectsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: Project[]; nextCursor: string | null; loadingMore: boolean };

/** The project list plus the mutations that keep it in step with the server. */
export function useProjects() {
  const { api } = useServices();
  const [state, setState] = useState<ProjectsState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.listProjects(undefined, { signal: controller.signal }).then(
      (page) => {
        setState({ status: "ready", items: page.items, nextCursor: page.next_cursor ?? null, loadingMore: false });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ status: "error", message: describeError(error) });
      },
    );
    return () => {
      controller.abort();
    };
  }, [api, attempt]);

  const reload = useCallback(() => {
    setState({ status: "loading" });
    setAttempt((n) => n + 1);
  }, []);

  const loadMore = useCallback(async () => {
    if (state.status !== "ready" || state.nextCursor === null || state.loadingMore) return;
    setState({ ...state, loadingMore: true });
    try {
      const page = await api.listProjects(state.nextCursor);
      setState((s) =>
        s.status === "ready"
          ? {
              status: "ready",
              items: [...s.items, ...page.items.filter((p) => !s.items.some((q) => q.id === p.id))],
              nextCursor: page.next_cursor ?? null,
              loadingMore: false,
            }
          : s,
      );
    } catch (error) {
      setState((s) => (s.status === "ready" ? { ...s, loadingMore: false } : s));
      throw error;
    }
  }, [api, state]);

  const replace = useCallback((project: Project) => {
    setState((s) =>
      s.status === "ready" ? { ...s, items: s.items.map((p) => (p.id === project.id ? project : p)) } : s,
    );
  }, []);

  const create = useCallback((title: string) => api.createProject(title), [api]);

  const rename = useCallback(
    async (id: string, title: string) => {
      replace(await api.renameProject(id, title));
    },
    [api, replace],
  );

  const remove = useCallback(
    async (id: string) => {
      await api.deleteProject(id);
      setState((s) => (s.status === "ready" ? { ...s, items: s.items.filter((p) => p.id !== id) } : s));
    },
    [api],
  );

  return { state, reload, loadMore, create, rename, remove };
}
