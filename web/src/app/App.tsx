import { lazy, Suspense } from "react";
import { Link, Outlet, Route, Routes } from "react-router";

import { AuthProvider } from "../auth/AuthProvider";
import { RequireAuth } from "../auth/RequireAuth";
import { SignInPage } from "../auth/SignInPage";
import { VerifyPage } from "../auth/VerifyPage";
import { ProjectPage } from "../projects/ProjectPage";
import { ProjectsPage } from "../projects/ProjectsPage";
import { SharePage } from "../share/SharePage";
import { AppShell } from "./AppShell";
import { ErrorBoundary } from "./ErrorBoundary";
import { FullPageMessage } from "./FullPage";
import { ServicesProvider, type Services } from "./services";

/**
 * DEV ONLY: the player's real-browser harness (editor/player/README.md). `import.meta.env.DEV`
 * is false in a production build, so the branch and its lazy chunk are dropped.
 */
const PlayerHarness = import.meta.env.DEV
  ? lazy(() => import("../editor/player/dev/PlayerHarness").then((m) => ({ default: m.PlayerHarness })))
  : null;

/** The route table. The router itself (Browser or Memory) is provided by the caller. */
export function App({ services }: { services: Services }) {
  return (
    <ErrorBoundary>
      <ServicesProvider services={services}>
        <Routes>
          {/* Public and outside AuthProvider: a share page never asks who the viewer is. */}
          <Route path="/s/:token" element={<SharePage />} />
          <Route element={<WithAuth />}>
            <Route path="/signin" element={<SignInPage />} />
            <Route path="/auth/verify" element={<VerifyPage />} />
            {PlayerHarness !== null && (
              <Route
                path="/__dev/player"
                element={
                  <Suspense fallback={null}>
                    <PlayerHarness />
                  </Suspense>
                }
              />
            )}
            <Route element={<RequireAuth />}>
              <Route element={<AppShell />}>
                <Route index element={<ProjectsPage />} />
                <Route path="projects/:projectId" element={<ProjectPage />} />
                <Route path="*" element={<NotFound />} />
              </Route>
            </Route>
          </Route>
        </Routes>
      </ServicesProvider>
    </ErrorBoundary>
  );
}

/** Every route but the public share page: they know who is signed in. */
function WithAuth() {
  return (
    <AuthProvider>
      <Outlet />
    </AuthProvider>
  );
}

function NotFound() {
  return (
    <FullPageMessage title="Page not found">
      <Link to="/">Go to your projects</Link>
    </FullPageMessage>
  );
}
