import type { Health } from "../api/types";

export interface AppProps {
  /** Injected in tests; the real shell (Track D) will fetch /healthz. */
  health?: Health;
}

export function App({ health }: AppProps) {
  return (
    <main>
      <h1>Cutline</h1>
      <p>Edit audio and video by editing the transcript.</p>
      {health !== undefined && <p data-testid="health">api: {health.status}</p>}
    </main>
  );
}
