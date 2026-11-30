/**
 * The `?` overlay: every registered shortcut, grouped, then `extra`: keys a component
 * handles itself while focused (e.g. the waveform's), listed under their own groups. While
 * open it pushes the "help" scope, so editor keys don't fire behind it; Escape or ? closes it.
 */
import { useEffect, useMemo, useRef } from "react";

import { useShortcutList } from "./hooks";
import { formatCombo, type Shortcut, type ShortcutRegistry } from "./shortcuts";
import styles from "./ShortcutHelp.module.css";

export const HELP_SCOPE = "help";

/** A key binding to list without registering it. */
export type ShortcutInfo = Pick<Shortcut, "id" | "keys" | "description" | "group">;

const NO_EXTRA: readonly ShortcutInfo[] = [];

export interface ShortcutHelpProps {
  registry: ShortcutRegistry;
  onClose: () => void;
  /** Listed after the registered shortcuts, by their own groups. */
  extra?: readonly ShortcutInfo[];
}

export function ShortcutHelp({ registry, onClose, extra = NO_EXTRA }: ShortcutHelpProps) {
  const shortcuts = useShortcutList(registry);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const popScope = registry.pushScope(HELP_SCOPE);
    const off = registry.register({
      id: "help.close",
      keys: ["Escape", "?"],
      description: "Close this help",
      group: "Help",
      scope: HELP_SCOPE,
      allowInInputs: true,
      run: () => {
        onCloseRef.current();
        return true;
      },
    });
    closeRef.current?.focus();
    return () => {
      off();
      popScope();
      returnTo?.focus();
    };
  }, [registry]);

  const groups = useMemo(() => {
    const byGroup = new Map<string, { id: string; keys: string[]; description: string }[]>();
    const listed: ShortcutInfo[] = shortcuts.filter((s) => (s.scope ?? "editor") !== HELP_SCOPE);
    for (const s of [...listed, ...extra]) {
      const list = byGroup.get(s.group) ?? [];
      list.push({ id: s.id, keys: s.keys.map((k) => formatCombo(k)), description: s.description });
      byGroup.set(s.group, list);
    }
    return [...byGroup.entries()];
  }, [shortcuts, extra]);

  return (
    <div className={styles.backdrop} onClick={onClose} role="presentation">
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcut-help-title"
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        <div className={styles.head}>
          <h2 id="shortcut-help-title">Keyboard shortcuts</h2>
          <button ref={closeRef} type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
        <div className={styles.groups}>
          {groups.map(([group, items]) => (
            <section key={group} aria-label={group}>
              <h3 className={styles.group}>{group}</h3>
              <dl className={styles.list}>
                {items.map((item) => (
                  <div key={item.id} className={styles.row}>
                    <dt className={styles.keys}>
                      {item.keys.map((k) => (
                        <kbd key={k}>{k}</kbd>
                      ))}
                    </dt>
                    <dd>{item.description}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <p className="muted">Shortcuts don't fire while you type in a field.</p>
      </div>
    </div>
  );
}
