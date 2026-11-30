import { useId, useRef, useState, type SubmitEvent } from "react";
import { Navigate, useSearchParams } from "react-router";

import { ApiError, describeError } from "../api/errors";
import { useServices } from "../app/services";
import { AuthLayout } from "./AuthLayout";
import styles from "./AuthLayout.module.css";
import { useAuth } from "./AuthProvider";
import { rememberReturnTo, safePath } from "./returnTo";

type Phase = { kind: "form"; error: string | null } | { kind: "sending" } | { kind: "sent"; email: string };

export function SignInPage() {
  const { api } = useServices();
  const { state } = useAuth();
  const [params] = useSearchParams();
  const [email, setEmail] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "form", error: null });
  const inputRef = useRef<HTMLInputElement>(null);
  const emailId = useId();
  const errorId = useId();

  const next = safePath(params.get("next"));
  if (state.status === "signedIn") return <Navigate to={next} replace />;

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const address = email.trim();
    if (address === "") {
      setPhase({ kind: "form", error: "Enter your email address." });
      inputRef.current?.focus();
      return;
    }
    setPhase({ kind: "sending" });
    try {
      await api.requestMagicLink(address);
      rememberReturnTo(next);
      setPhase({ kind: "sent", email: address });
    } catch (error) {
      const message =
        error instanceof ApiError && error.status === 422 ? "Enter a valid email address." : describeError(error);
      setPhase({ kind: "form", error: message });
      inputRef.current?.focus();
    }
  };

  if (phase.kind === "sent") {
    return (
      <AuthLayout>
        <div className={styles.heading} role="status">
          <h1>Check your email</h1>
          <p className="muted">
            We sent a sign-in link to <strong>{phase.email}</strong>. Open it on this device to continue. The link
            works once.
          </p>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              setPhase({ kind: "form", error: null });
            }}
          >
            Use a different email
          </button>
        </div>
      </AuthLayout>
    );
  }

  const error = phase.kind === "form" ? phase.error : null;
  return (
    <AuthLayout>
      <div className={styles.heading}>
        <h1>Sign in</h1>
        <p className="muted">We'll email you a link. No password needed.</p>
      </div>
      <form className={styles.form} onSubmit={(e) => void submit(e)} noValidate>
        <div className="field">
          <label className="field-label" htmlFor={emailId}>
            Email
          </label>
          <input
            ref={inputRef}
            id={emailId}
            className="input"
            type="email"
            name="email"
            autoComplete="email"
            inputMode="email"
            placeholder="you@example.com"
            required
            autoFocus
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
            aria-invalid={error !== null}
            aria-describedby={error !== null ? errorId : undefined}
          />
        </div>
        {error !== null && (
          <p id={errorId} className="notice notice-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={phase.kind === "sending"}>
          {phase.kind === "sending" ? "Sending…" : "Email me a sign-in link"}
        </button>
      </form>
    </AuthLayout>
  );
}
