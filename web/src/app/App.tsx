import { Link, Route, Routes } from "react-router";

import { AuthProvider } from "../auth/AuthProvider";
import { RequireAuth } from "../auth/RequireAuth";
import { SignInPage } from "../auth/SignInPage";
import { VerifyPage } from "../auth/VerifyPage";
import { ProjectPage } from "../projects/ProjectPage";
import { ProjectsPage } from "../projects/ProjectsPage";
import { AppShell } from "./AppShell";
import { ErrorBoundary } from "./ErrorBoundary";
import { FullPageMessage } from "./FullPage";
import { ServicesProvider, type Services } from "./services";

/** The route table. The router itself (Browser or Memory) is provided by the caller. */
export function App({ services }: { services: Services }) {
  return (
    <ErrorBoundary>
      <ServicesProvider services={services}>
        <AuthProvider>
          <Routes>
            <Route path="/signin" element={<SignInPage />} />
            <Route path="/auth/verify" element={<VerifyPage />} />
            <Route element={<RequireAuth />}>
              <Route element={<AppShell />}>
                <Route index element={<ProjectsPage />} />
                <Route path="projects/:projectId" element={<ProjectPage />} />
                <Route path="*" element={<NotFound />} />
              </Route>
            </Route>
          </Routes>
        </AuthProvider>
      </ServicesProvider>
    </ErrorBoundary>
  );
}

function NotFound() {
  return (
    <FullPageMessage title="Page not found">
      <Link to="/">Go to your projects</Link>
    </FullPageMessage>
  );
}
