import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The one place that decides which `welcome.md` Tandem opens (#2605).
 *
 * Both the first-run auto-open (`index.ts`) and the Settings "Replay tutorial"
 * target (`welcomePath` in `/api/info`, wired in `mcp/server.ts`) call this, so
 * the two can never name different files again. Before #2605 they did: the
 * auto-open used `TANDEM_DATA_DIR`, Replay used the bundled resource copy, and
 * on the desktop app Replay therefore opened a second, writable welcome tab
 * inside Tandem's own install folder.
 *
 * - `TANDEM_DATA_DIR` set (trimmed, non-empty): the app-data copy, which the
 *   Tauri shell copies there if absent. No fallback to the bundled copy when
 *   that file is missing: opening the bundled copy writable is the bug. The
 *   caller's open then fails with ENOENT, which both callers already report.
 * - Unset: the package root (`../..` from this module, the same anchor
 *   `index.ts` uses for `projectRoot`), which is the repo root in dev and the
 *   package root in the npm install and the bundle.
 *
 * Read per call, so a test can stub the environment.
 */
export function resolveWelcomeSamplePath(): string {
  const dataDir = process.env.TANDEM_DATA_DIR?.trim();
  const base = dataDir
    ? dataDir
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  return path.join(base, "sample", "welcome.md");
}

/**
 * `resolveWelcomeSamplePath()` when that file exists, else undefined. This is
 * `/api/info`'s `welcomePath`: Settings hides "Replay tutorial" when it is
 * absent, so a missing app-data copy must not be reported as present (#2605).
 */
export function existingWelcomeSamplePath(): string | undefined {
  const p = resolveWelcomeSamplePath();
  return existsSync(p) ? p : undefined;
}
