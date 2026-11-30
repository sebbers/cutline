import styles from "./Wordmark.module.css";

/** "Cutline" with a dashed cut line running under it. */
export function Wordmark() {
  return (
    <span className={styles.wordmark}>
      Cut<span className={styles.cut}>line</span>
    </span>
  );
}
