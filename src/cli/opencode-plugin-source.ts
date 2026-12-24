/**
 * The OpenCode wake plugin as Tandem ships it (`opencode-plugin/tandem-wake.js`,
 * in package.json `files` and Tauri's `bundle.resources`).
 *
 * Here for the reason `skill-content.ts` is: two levels above this file, and two
 * above `dist/server/` and `dist/cli/`, is the package root. Read when setup or
 * doctor asks, never at module load, so a missing file cannot stop Tandem.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function readOpencodePluginSource(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(resolve(here, "../../opencode-plugin/tandem-wake.js"), "utf-8");
}
