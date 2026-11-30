import { Navigate, Outlet, useLocation } from "react-router";

import { FullPageMessage, FullPageSpinner } from "../app/FullPage";
import { useAuth } from "./AuthProvider";

/** Renders the child routes for a signed-in user; sends everyone else to /signin. */
export function RequireAuth() {
  const { state, retry } = useAuth();
  const location = useLocation();

  switch (state.status) {
    case "loading":
      return <FullPageSpinner label="Loading Cutline" />;
    case "error":
      return (
        <FullPageMessage title="Can't reach Cutline" action={{ label: "Try again", onClick: retry }}>
          {state.message}
        </FullPageMessage>
      );
    case "signedOut": {
      const next = location.pathname + location.search;
      const to = next === "/" ? "/signin" : `/signin?next=${encodeURIComponent(next)}`;
      return <Navigate to={to} replace />;
    }
    case "signedIn":
      return <Outlet />;
  }
}
