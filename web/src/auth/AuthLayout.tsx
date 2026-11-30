import type { ReactNode } from "react";

import { Wordmark } from "../app/Wordmark";
import styles from "./AuthLayout.module.css";

/** The centered card used by sign-in and verify. */
export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className={styles.page}>
      <main className={`surface ${styles.card}`}>
        <div className={styles.brand}>
          <Wordmark />
        </div>
        {children}
      </main>
      <p className={styles.tagline}>Edit audio and video by editing the transcript.</p>
    </div>
  );
}
