import { Component, type ErrorInfo, type ReactNode } from "react";

import { FullPageMessage } from "./FullPage";

interface State {
  failed: boolean;
}

/** Catches a render error anywhere below it, so a bug shows a message instead of a blank page. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("Unhandled UI error", error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <FullPageMessage
        title="Something went wrong"
        action={{
          label: "Reload",
          onClick: () => {
            window.location.reload();
          },
        }}
      >
        Cutline hit an unexpected error. Reloading usually fixes it; your uploads and edits on the server are safe.
      </FullPageMessage>
    );
  }
}
