import fs from "node:fs";
import path from "node:path";

import { REAPER_NOT_FOUND_MARKER } from "../../shared/launcher/contract.js";

/**
 * Resolve the `tandem-reaper` helper binary path for the Claude Code launcher
 * and the managed ACP agent.
 * Extracted from `supervisor.ts` to keep it under its file-size ceiling;
 * resolution order and production guards are unchanged.
 */
export function resolveLauncherReaperPath(): string {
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
  const devPath = path.resolve(process.cwd(), "reaper", "target", "release", exeName);
  if (fs.existsSync(devPath) && process.env.NODE_ENV !== "production") return devPath;
  throw new Error(`${REAPER_NOT_FOUND_MARKER} (checked ${adjacent})`);
}
