import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { ApiError, describeError } from "../api/errors";
import { Spinner } from "../app/FullPage";
import { useServices } from "../app/services";
import { AuthLayout } from "./AuthLayout";
import styles from "./AuthLayout.module.css";
import { useAuth } from "./AuthProvider";
import { takeReturnTo } from "./returnTo";

/** /auth/verify?token=…: trade the magic-link token for a session, then go to the projects. */
export function VerifyPage() {
  const { api } = useServices();
  const { signedIn } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [error, setError] = useState<string | null>(token === "" ? "This sign-in link is incomplete." : null);
  // A token works once, so never send it twice (StrictMode runs effects twice in development).
  const sentFor = useRef<string | null>(null);

  useEffect(() => {
    if (token === "" || sentFor.current === token) return;
    sentFor.current = token;
    api.verify(token).then(
      (session) => {
        signedIn(session.user);
        void navigate(takeReturnTo(), { replace: true });
      },
      (e: unknown) => {
        setError(
          e instanceof ApiError && e.status === 400
            ? "This sign-in link has expired or was already used."
            : describeError(e),
        );
      },
    );
  }, [api, token, signedIn, navigate]);

  return (
    <AuthLayout>
      {error === null ? (
        <div className={styles.heading}>
          <h1>Signing you in…</h1>
          <Spinner label="Checking your sign-in link" />
        </div>
      ) : (
        <>
          <div className={styles.heading}>
            <h1>Couldn't sign you in</h1>
            <p className="muted" role="alert">
              {error}
            </p>
          </div>
          <div className={styles.actions}>
            <Link className="btn btn-primary" to="/signin">
              Get a new link
            </Link>
          </div>
        </>
      )}
    </AuthLayout>
  );
}
