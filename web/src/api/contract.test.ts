/**
 * contracts/ts/api.d.ts must be what openapi-typescript generates from
 * contracts/openapi.json (whose freshness against the api is checked by pytest).
 * If this fails, run `make contract`.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const web = fileURLToPath(new URL("../..", import.meta.url));

describe("generated API types", () => {
  it("are up to date with contracts/openapi.json", () => {
    let status = 0;
    try {
      execFileSync(
        process.execPath,
        [
          "node_modules/openapi-typescript/bin/cli.js",
          "../contracts/openapi.json",
          "-o",
          "../contracts/ts/api.d.ts",
          "--check",
        ],
        { cwd: web, stdio: "pipe", timeout: 30_000 },
      );
    } catch (e) {
      status = (e as { status?: number }).status ?? 1;
    }
    expect(status, "contracts/ts/api.d.ts is stale: run `make contract`").toBe(0);
  });
});
