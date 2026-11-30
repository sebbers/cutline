import { Link, Outlet } from "react-router";

import { useAuth } from "../auth/AuthProvider";
import styles from "./AppShell.module.css";
import { Wordmark } from "./Wordmark";

/** Header and page frame for signed-in pages. */
export function AppShell() {
  const { state, signOut } = useAuth();
  return (
    <div className={styles.shell}>
      <a className={styles.skip} href="#main">
        Skip to content
      </a>
      <header className={styles.header}>
        <div className={styles.bar}>
          <Link to="/" className={styles.home} aria-label="Cutline, all projects">
            <Wordmark />
          </Link>
          {state.status === "signedIn" && (
            <div className={styles.account}>
              <span className={styles.email} title={state.user.email}>
                {state.user.email}
              </span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void signOut()}>
                Sign out
              </button>
            </div>
          )}
        </div>
      </header>
      <main id="main" className={styles.main} tabIndex={-1}>
        <Outlet />
      </main>
    </div>
  );
}
