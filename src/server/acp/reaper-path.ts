import fs from "node:fs";
import path from "node:path";

/**
 * Resolve the `tandem-reaper` helper binary path for managed ACP child processes,
 * mirroring `launcher/supervisor.ts`'s resolution order and production guards.
 */

export const ACP_REAPER_NOT_FOUND_MARKER = "tandem-reaper binary not found";

export function resolveAcpReaperPath(): string {
  const exeName = process.platform === "win32" ? "tandem-reaper.exe" : "tandem-reaper";
  if (
    process.env.NODE_ENV !== "production" &&
    process.env.TANDEM_TAURI_SIDECAR !== "1" &&
    process.env.TANDEM_REAPER_PATH &&
    fs.existsSync(process.env.TANDEM_REAPER_PATH)
  ) {
    return process.env.TANDEM_REAPER_PATH;
  }
  const adjacent = path.join(path.dirname(process.execPath), exeName);
  if (fs.existsSync(adjacent)) return adjacent;
  if (process.env.TANDEM_TAURI_SIDECAR) {
    const tauriBin = path.join(path.dirname(process.execPath), "binaries", exeName);
    if (fs.existsSync(tauriBin)) return tauriBin;
  }
  const devPath = path.resolve(process.cwd(), "reaper", "target", "release", exeName);
  if (fs.existsSync(devPath) && process.env.NODE_ENV !== "production") return devPath;
  const tauriDevBin = path.resolve(
    process.cwd(),
    "src-tauri",
    "binaries",
    process.platform === "win32"
      ? "tandem-reaper-x86_64-pc-windows-msvc.exe"
      : process.platform === "darwin"
        ? `tandem-reaper-${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`
        : `tandem-reaper-${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-gnu`,
  );
  if (fs.existsSync(tauriDevBin) && process.env.NODE_ENV !== "production") return tauriDevBin;
  throw new Error(`${ACP_REAPER_NOT_FOUND_MARKER} (checked ${adjacent})`);
}
