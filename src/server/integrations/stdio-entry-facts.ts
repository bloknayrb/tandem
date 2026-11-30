/**
 * The two facts that decide which stdio `tandem` entry Claude Desktop gets:
 * the version an `npx` spec pins, and whether the writer can emit its own Node
 * and bridge instead (#1610).
 *
 * A leaf, so `apply.ts` (the writer) and `entry-expectation.ts` (what
 * `tandem doctor` calls current) read the same predicate without importing each
 * other: what the doctor calls current is what the writer emits.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UNKNOWN_CLI_VERSION } from "../../shared/integrations/npx-entry-spec.js";
import { BARE_NODE } from "./node-binary.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Injected by tsup at build time. This module is bundled into BOTH `dist/cli`
// (carries `__TANDEM_VERSION__`) and `dist/server` (carries `__APP_VERSION__`),
// and neither define exists in both bundles. esbuild leaves a *bare* reference
// to an absent define as a free global → runtime ReferenceError (no build
// error), so each MUST be `typeof`-guarded — mirroring `APP_VERSION` in
// `src/server/mcp/server.ts`. The disk fallback only runs in tsx dev / vitest,
// where `__dirname` (src/server/integrations) resolves the repo-root
// package.json via the same two candidates server.ts uses.
declare const __TANDEM_VERSION__: string;
declare const __APP_VERSION__: string;
export function resolveCliVersion(): string {
  if (typeof __TANDEM_VERSION__ !== "undefined") return __TANDEM_VERSION__;
  if (typeof __APP_VERSION__ !== "undefined") return __APP_VERSION__;
  for (const rel of ["../../package.json", "../../../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(__dirname, rel), "utf8")) as { version: string };
      if (pkg.version) return pkg.version;
    } catch {
      // try next candidate
    }
  }
  console.error("[Tandem] Could not resolve CLI version for npx pin; using unpinned fallback");
  return UNKNOWN_CLI_VERSION;
}

// Pinning the npx spec to an exact version forces `npm exec` to fetch/run the
// correct published `tandem-editor` instead of reusing whatever (possibly
// stale, pre-`mcp-stdio`) global copy is installed — the root cause of the
// "Server disconnected"/"Could not attach" failure. See the plan/ADR notes.
export const CLI_VERSION = resolveCliVersion();

/**
 * Which stdio shape `apply.ts#buildStdioTandemEntry` writes for Claude Desktop:
 * its own Node and bridge when both are usable, else the `npx` floor.
 */
export function stdioTierFor(nodeBinary: string, bridge: string): "node-bridge" | "npx" {
  return nodeBinary !== BARE_NODE && existsSync(bridge) ? "node-bridge" : "npx";
}
