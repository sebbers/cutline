import type { ReactNode } from "react";

import { focusOnMount } from "./focus";
import styles from "./FullPage.module.css";

export function Spinner({ label }: { label: string }) {
  return (
    <span className={styles.spinner} role="status">
      <span className="visually-hidden">{label}</span>
    </span>
  );
}

export function FullPageSpinner({ label }: { label: string }) {
  return (
    <div className={styles.page}>
      <Spinner label={label} />
    </div>
  );
}

export function FullPageMessage({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className={styles.page}>
      <div className={styles.message}>
        <h1 ref={focusOnMount} tabIndex={-1}>
          {title}
        </h1>
        {children !== undefined && <p className="muted">{children}</p>}
        {action && (
          <button type="button" className="btn btn-primary" onClick={action.onClick}>
            {action.label}
          </button>
        )}
      </div>
    </div>
  );
}
