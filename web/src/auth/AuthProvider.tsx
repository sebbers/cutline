/**
 * Who is signed in. Asks GET /v1/auth/me once on load; any 401 from any call afterwards
 * flips the state to signed out, and RequireAuth then sends the user to /signin.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { UnauthorizedError, describeError } from "../api/errors";
import type { User } from "../api/types";
import { useServices } from "../app/services";

export type AuthState =
  | { status: "loading" }
  | { status: "signedOut" }
  | { status: "signedIn"; user: User }
  | { status: "error"; message: string };

interface AuthContextValue {
  state: AuthState;
  /** Called by the verify page with the user the session belongs to. */
  signedIn: (user: User) => void;
  signOut: () => Promise<void>;
  retry: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { api } = useServices();
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  // Bumped by signedIn(), so a session probe that started earlier can't undo a fresh sign-in.
  const generation = useRef(0);

  useEffect(() => {
    api.setOnUnauthorized(() => {
      setState({ status: "signedOut" });
    });
    return () => {
      api.setOnUnauthorized(undefined);
    };
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    const started = generation.current;
    api.me({ signal: controller.signal }).then(
      (user) => {
        if (generation.current === started) setState({ status: "signedIn", user });
      },
      (error: unknown) => {
        if (controller.signal.aborted || generation.current !== started) return;
        setState(
          error instanceof UnauthorizedError
            ? { status: "signedOut" }
            : { status: "error", message: describeError(error) },
        );
      },
    );
    return () => {
      controller.abort();
    };
  }, [api, attempt]);

  const signedIn = useCallback((user: User) => {
    generation.current += 1;
    setState({ status: "signedIn", user });
  }, []);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Signed out either way: a 401 means the session was already gone.
    }
    setState({ status: "signedOut" });
  }, [api]);

  const retry = useCallback(() => {
    setState({ status: "loading" });
    setAttempt((n) => n + 1);
  }, []);

  const value = useMemo(() => ({ state, signedIn, signOut, retry }), [state, signedIn, signOut, retry]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) throw new Error("useAuth needs an <AuthProvider>");
  return value;
}
