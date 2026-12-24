import fs from "node:fs";
import path from "node:path";

import { REAPER_NOT_FOUND_MARKER } from "../../shared/launcher/contract.js";
import { type DevAllowanceBuild, devAllowanceBuild } from "../models/dev-allowance-build.js";
import { isTauriSidecar } from "../platform.js";

/** This install never had a `tandem-reaper`: only the desktop app ships it, so
 *  reinstalling the npm package cannot help. */
export class ReaperNeedsDesktopAppError extends Error {
  override readonly name = "ReaperNeedsDesktopAppError";
}

/** What the user is told when Claude can't be started for want of a reaper. */
export function reaperMissingText(err: unknown): string {
  return err instanceof ReaperNeedsDesktopAppError
    ? "Only the Tandem desktop app can start Claude for you. With this install, start Claude Code yourself."
    : "Claude launcher binary missing — reinstall Tandem to restore it.";
}

/**
 * Never in a release build, where the working folder is wherever the user
 * started `tandem`: a cloned repository could carry a program there, and Tandem
 * would run it. A desktop dev build runs the bundled server too; only a
 * packaged one sets NODE_ENV (`sidecar_env_pairs`). A bundle run by hand from a
 * checkout can't be told from an npm install, and needs TANDEM_REAPER_PATH.
 */
function mayUseWorkingFolder(build: DevAllowanceBuild, sidecar: boolean): boolean {
  return build !== "release" || (sidecar && process.env.NODE_ENV !== "production");
}

/**
 * Resolve the `tandem-reaper` helper binary path for the Claude Code launcher
 * and the managed ACP agent.
 * Extracted from `supervisor.ts` to keep it under its file-size ceiling.
 */
export function resolveLauncherReaperPath(
  argv: readonly string[] = process.argv,
  build: DevAllowanceBuild = devAllowanceBuild(argv),
): string {
  const exeName = process.platform === "win32" ? "tandem-reaper.exe" : "tandem-reaper";
  // TANDEM_REAPER_PATH is honored only in dev/test runtimes — both
  // NODE_ENV !== "production" AND not a Tauri sidecar build. Belt-and-suspenders
  // against a malicious shell rc redirecting the reaper inside a packaged sidecar
  // where NODE_ENV may not always be set to "production".
  if (
    process.env.NODE_ENV !== "production" &&
    process.env.TANDEM_TAURI_SIDECAR !== "1" &&
    process.env.TANDEM_REAPER_PATH &&
    fs.existsSync(process.env.TANDEM_REAPER_PATH)
  ) {
    return process.env.TANDEM_REAPER_PATH;
  }
  // 1. Same directory as the running Node binary (npm install layout).
  const adjacent = path.join(path.dirname(process.execPath), exeName);
  if (fs.existsSync(adjacent)) return adjacent;
  // 2. Tauri sidecar layout (resourceDir/binaries/).
  if (process.env.TANDEM_TAURI_SIDECAR) {
    const tauriBin = path.join(path.dirname(process.execPath), "binaries", exeName);
    if (fs.existsSync(tauriBin)) return tauriBin;
  }
  // 3. Dev: top-level reaper crate output.
  const sidecar = isTauriSidecar(argv);
  const devPath = path.resolve(process.cwd(), "reaper", "target", "release", exeName);
  if (mayUseWorkingFolder(build, sidecar) && fs.existsSync(devPath)) return devPath;
  const text = `${REAPER_NOT_FOUND_MARKER} (checked ${adjacent})`;
  throw build === "release" && !sidecar ? new ReaperNeedsDesktopAppError(text) : new Error(text);
}
