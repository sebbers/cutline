import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { ApiError, describeError } from "../api/errors";
import { Spinner } from "../app/FullPage";
import { useServices } from "../app/services";
import { AuthLayout } from "./AuthLayout";
import styles from "./AuthLayout.module.css";
import { useAuth } from "./AuthProvider";
import { takeReturnTo } from "./returnTo";

const EXPIRED = "This sign-in link has expired or was already used.";
/** Anything shorter, or with characters a URL-safe token never has, can't be a real link. */
const MIN_TOKEN_LENGTH = 16;
const TOKEN_SHAPE = /^[A-Za-z0-9_\-.~]+$/;

function initialError(token: string): string | null {
  if (token === "") return "This sign-in link is incomplete.";
  if (token.length < MIN_TOKEN_LENGTH || !TOKEN_SHAPE.test(token)) return EXPIRED;
  return null;
}

/** /auth/verify?token=…: trade the magic-link token for a session, then go to the projects. */
export function VerifyPage() {
  const { api } = useServices();
  const { signedIn } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [error, setError] = useState<string | null>(() => initialError(token));
  // A token works once, so never send it twice (StrictMode runs effects twice in development).
  const sentFor = useRef<string | null>(null);

  useEffect(() => {
    if (initialError(token) !== null || sentFor.current === token) return;
    sentFor.current = token;
    api.verify(token).then(
      (session) => {
        signedIn(session.user);
        void navigate(takeReturnTo(), { replace: true });
      },
      (e: unknown) => {
        setError(
          // 400: unknown, used or expired; 422: malformed. Both read the same to a user.
          e instanceof ApiError && (e.status === 400 || e.status === 422) ? EXPIRED : describeError(e),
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
