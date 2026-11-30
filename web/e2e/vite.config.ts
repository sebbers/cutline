/**
 * The web dev server for the end-to-end tests: the app's own Vite config on the E2E port,
 * proxying `/v1` to the E2E api, with its own dependency cache so it can run next to
 * `npm run dev` without either rewriting the other's optimized deps.
 */
import { mergeConfig } from "vite";

import base from "../vite.config";
import { API_ORIGIN, WEB_DIR, WEB_PORT } from "./env";

export default mergeConfig(base, {
  root: WEB_DIR,
  cacheDir: "node_modules/.vite-e2e",
  clearScreen: false,
  server: {
    port: WEB_PORT,
    strictPort: true,
    proxy: { "/v1": API_ORIGIN, "/healthz": API_ORIGIN },
  },
});
