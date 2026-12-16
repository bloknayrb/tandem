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
 *   first-run open then fails with ENOENT, which it reports; Replay
 *   (`routes/replay-tutorial.ts`) recreates the file from the pristine text.
 * - Unset: the package root (`../..` from this module, the same anchor
 *   `index.ts` uses for `projectRoot`), which is the repo root in dev and the
 *   package root in the npm install and the bundle.
 *
 * Read per call, so a test can stub the environment.
 */
export function resolveWelcomeSamplePath(): string {
  const dataDir = process.env.TANDEM_DATA_DIR?.trim();
  return welcomeUnder(dataDir ? dataDir : packageRoot());
}

/**
 * The package root's own `sample/welcome.md`: the repo's file in dev, the
 * package's in an npm install, the sidecar bundle's in the desktop app. Only
 * `welcome-pristine.ts` reads it, as the pristine text's fallback when the
 * build-time define is absent (tsx, vitest). Never opened as a document by
 * this name: when `TANDEM_DATA_DIR` is unset `resolveWelcomeSamplePath()`
 * returns the same path, and that is the one opened.
 */
export function packageWelcomeSamplePath(): string {
  return welcomeUnder(packageRoot());
}

function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

function welcomeUnder(base: string): string {
  return path.join(base, "sample", "welcome.md");
}
