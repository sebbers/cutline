import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const contracts = fileURLToPath(new URL("../contracts", import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@contracts": contracts },
  },
  server: {
    port: 5173,
    strictPort: true,
    // The api runs on :8000 in development (see README).
    proxy: {
      "/v1": "http://localhost:8000",
      "/healthz": "http://localhost:8000",
    },
    fs: { allow: [".", contracts] },
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "node",
    // Every test has a hard limit; the Makefile adds a wall-clock limit on top.
    testTimeout: 10_000,
    hookTimeout: 10_000,
    teardownTimeout: 5_000,
    pool: "forks",
  },
});
