import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReaperNeedsDesktopAppError,
  resolveLauncherReaperPath,
} from "../../../src/server/launcher/reaper-path.js";
import { REAPER_NOT_FOUND_MARKER } from "../../../src/shared/launcher/contract.js";

describe("finding tandem-reaper from the working folder", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const plant = (): string => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-reaper-path-"));
    const name = process.platform === "win32" ? "tandem-reaper.exe" : "tandem-reaper";
    const file = path.join(dir, "reaper", "target", "release", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    vi.stubEnv("TANDEM_REAPER_PATH", "");
    return file;
  };

  it("uses the crate's own build when Tandem runs from source", () => {
    const file = plant();
    vi.stubEnv("NODE_ENV", "");
    expect(resolveLauncherReaperPath([], "source")).toBe(file);
    vi.stubEnv("NODE_ENV", "production");
    expect(() => resolveLauncherReaperPath([], "source")).toThrow(REAPER_NOT_FOUND_MARKER);
  });

  it("never runs a program from there in a release, and says only the desktop app has one", () => {
    plant();
    expect(() => resolveLauncherReaperPath([], "release")).toThrow(ReaperNeedsDesktopAppError);
  });

  it("uses it in a desktop dev build, never in a packaged one", () => {
    const file = plant();
    const sidecar = ["node", "index.js", "--tauri-sidecar"];
    vi.stubEnv("NODE_ENV", "");
    expect(resolveLauncherReaperPath(sidecar, "release")).toBe(file);
    vi.stubEnv("NODE_ENV", "production");
    expect(() => resolveLauncherReaperPath(sidecar, "release")).toThrow(REAPER_NOT_FOUND_MARKER);
    expect(() => resolveLauncherReaperPath(sidecar, "release")).not.toThrow(
      ReaperNeedsDesktopAppError,
    );
  });
});
