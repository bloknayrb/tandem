import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  checkOpencodeMcpConfigOutcome,
  evaluateOpencodeCli,
} from "../../../src/cli/doctor-opencode.js";
import { parseTargetArgs } from "../../../src/cli/setup.js";
import {
  applyOpencodeConfig,
  detectOpencodeTarget,
  projectOpencodeMcpEntry,
  readOpencodeTandemEntry,
  removeOpencodeTandemEntry,
} from "../../../src/server/integrations/opencode-config.js";
import {
  ConfigRefusalError,
  PathRejectedError,
} from "../../../src/server/integrations/path-safety.js";
import { opencodeConfigTarget } from "../../../src/shared/integrations/client-config-paths.js";
import {
  detectOpencodeCli,
  isOpencodeBareNameLaunchable,
  resolveOpencodeLaunch,
} from "../../../src/shared/integrations/detect-opencode-cli.js";

describe("opencode integration (Phase 2)", () => {
  let tmpRoot: string;
  let homeDir: string;
  let appDataDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-opencode-test-"));
    homeDir = path.join(tmpRoot, "home");
    appDataDir = path.join(tmpRoot, "appdata");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe("opencodeConfigTarget", () => {
    it("lets homeOverride beat XDG_CONFIG_HOME", () => {
      const prev = process.env.XDG_CONFIG_HOME;
      process.env.XDG_CONFIG_HOME = "/should/not/be/used";
      try {
        const target = opencodeConfigTarget({ homeOverride: homeDir });
        expect(target.path).toBe(path.join(homeDir, ".config", "opencode", "opencode.json"));
        expect(target.jsoncPath).toBe(path.join(homeDir, ".config", "opencode", "opencode.jsonc"));
        expect(target.screenInput).toBe(homeDir);
      } finally {
        if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prev;
      }
    });

    it("surfaces raw UNC xdgConfigHomeOverride in screenInput for pre-join rejection", () => {
      const unc = "\\\\attacker\\share\\xdg";
      const target = opencodeConfigTarget({ xdgConfigHomeOverride: unc });
      expect(target.screenInput).toBe(unc);
      const res = readOpencodeTandemEntry(target.path, target.screenInput);
      expect(res.status).toBe("error");
    });
  });

  describe("detectOpencodeCli & resolveOpencodeLaunch", () => {
    it("detects binary in ~/.opencode/bin as INSTALLED_NOT_ON_PATH", () => {
      const binDir = path.join(homeDir, ".opencode", "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const binPath = path.join(binDir, "opencode");
      fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const presence = detectOpencodeCli({
        homeOverride: homeDir,
        pathOverride: "",
        platformOverride: "linux",
      });
      expect(presence).toBe("INSTALLED_NOT_ON_PATH");

      const resolved = resolveOpencodeLaunch({
        homeOverride: homeDir,
        pathOverride: "",
        platformOverride: "linux",
      });
      expect(resolved.command).toBe(path.resolve(binPath));
      expect(resolved.knownUnstartable).toBe(false);
    });

    it("rejects Windows .cmd shim as knownUnstartable (bareNameLaunchable=false)", () => {
      const fakeBinDir = path.join(tmpRoot, "winbin");
      fs.mkdirSync(fakeBinDir, { recursive: true });
      fs.writeFileSync(path.join(fakeBinDir, "opencode.cmd"), "@echo off\r\n");

      const launchable = isOpencodeBareNameLaunchable({
        homeOverride: homeDir,
        pathOverride: fakeBinDir,
        platformOverride: "win32",
      });
      expect(launchable).toBe(false);
    });

    it("accepts Windows native opencode.exe on PATH", () => {
      const fakeBinDir = path.join(tmpRoot, "winbin-exe");
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const exe = path.join(fakeBinDir, "opencode.exe");
      fs.writeFileSync(exe, "MZ");

      const resolved = resolveOpencodeLaunch({
        homeOverride: homeDir,
        pathOverride: fakeBinDir,
        platformOverride: "win32",
      });
      expect(resolved.command).toBe(path.resolve(exe));
      expect(resolved.knownUnstartable).toBe(false);
    });
  });

  describe("projectOpencodeMcpEntry (#1558 secrets scrub)", () => {
    it("strips headers, env, environment, and oauth fields", () => {
      const projected = projectOpencodeMcpEntry({
        type: "remote",
        url: "http://127.0.0.1:3479/mcp",
        headers: { Authorization: "Bearer super-secret" },
        env: { SECRET: "1" },
        environment: { SECRET2: "2" },
        oauth: { clientId: "x", clientSecret: "y" },
      });
      expect(projected).toEqual({
        type: "remote",
        url: "http://127.0.0.1:3479/mcp",
      });
    });
  });

  describe("applyOpencodeConfig, readOpencodeTandemEntry & removeOpencodeTandemEntry", () => {
    it("creates opencode.json cleanly and reads back scrubbed entry", async () => {
      const cfgPath = path.join(homeDir, ".config", "opencode", "opencode.json");
      const res = await applyOpencodeConfig(cfgPath, {
        url: "http://127.0.0.1:3479/mcp",
        authToken: "tok-123",
        allowedRoots: [tmpRoot],
        appDataDir,
      });
      expect(res.changed).toBe(true);

      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      expect(raw.mcp.tandem).toEqual({
        type: "remote",
        url: "http://127.0.0.1:3479/mcp",
        oauth: false,
        headers: { Authorization: "Bearer tok-123" },
      });

      const read = readOpencodeTandemEntry(cfgPath);
      expect(read.status).toBe("ok");
      expect(read.tandemEntry).toEqual({ type: "remote", url: "http://127.0.0.1:3479/mcp" });
      expect("headers" in (read.tandemEntry ?? {})).toBe(false);
    });

    it("writes into mcp.servers.tandem when OpenCode v2 mcp.servers already exists, creates backup, and removes cleanly", async () => {
      const cfgDir = path.join(homeDir, ".config", "opencode");
      fs.mkdirSync(cfgDir, { recursive: true });
      const cfgPath = path.join(cfgDir, "opencode.json");
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          mcp: { servers: { other: { type: "remote", url: "http://127.0.0.1:9999" } } },
        }),
      );

      const res = await applyOpencodeConfig(cfgPath, {
        url: "http://127.0.0.1:3479/mcp",
        allowedRoots: [tmpRoot],
        appDataDir,
      });
      expect(res.changed).toBe(true);
      expect(res.backupPath).toBeDefined();
      expect(fs.existsSync(res.backupPath!)).toBe(true);

      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      expect(raw.mcp.servers.tandem).toEqual({
        type: "remote",
        url: "http://127.0.0.1:3479/mcp",
        oauth: false,
      });
      expect(raw.mcp.servers.other).toBeDefined();

      // Re-applying identical config is a no-op
      const res2 = await applyOpencodeConfig(cfgPath, {
        url: "http://127.0.0.1:3479/mcp",
        allowedRoots: [tmpRoot],
        appDataDir,
      });
      expect(res2.changed).toBe(false);

      // Removal removes tandem and preserves other
      const rem = await removeOpencodeTandemEntry(cfgPath, {
        allowedRoots: [tmpRoot],
        appDataDir,
      });
      expect(rem.changed).toBe(true);
      const after = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      expect(after.mcp.servers.tandem).toBeUndefined();
      expect(after.mcp.servers.other).toBeDefined();
    });

    it("refuses comment-bearing sibling opencode.jsonc on both read and write", async () => {
      const cfgDir = path.join(homeDir, ".config", "opencode");
      fs.mkdirSync(cfgDir, { recursive: true });
      const cfgPath = path.join(cfgDir, "opencode.json");
      fs.writeFileSync(path.join(cfgDir, "opencode.jsonc"), '{\n // user comment\n "mcp": {}\n}\n');

      const read = readOpencodeTandemEntry(cfgPath);
      expect(read.status).toBe("malformed");
      expect(read.jsoncBlocking).toBe(true);

      await expect(
        applyOpencodeConfig(cfgPath, {
          url: "http://127.0.0.1:3479/mcp",
          allowedRoots: [tmpRoot],
          appDataDir,
        }),
      ).rejects.toBeInstanceOf(ConfigRefusalError);
    });

    it("refuses symlinked opencode.json without following it", async () => {
      const cfgDir = path.join(homeDir, ".config", "opencode");
      fs.mkdirSync(cfgDir, { recursive: true });
      const outside = path.join(tmpRoot, "outside.json");
      fs.writeFileSync(outside, "{}");
      const cfgPath = path.join(cfgDir, "opencode.json");
      fs.symlinkSync(outside, cfgPath);

      expect(detectOpencodeTarget({ homeOverride: homeDir })).toBeNull();
      expect(readOpencodeTandemEntry(cfgPath).status).toBe("error");
      await expect(
        applyOpencodeConfig(cfgPath, {
          url: "http://127.0.0.1:3479/mcp",
          allowedRoots: [tmpRoot],
          appDataDir,
        }),
      ).rejects.toBeInstanceOf(PathRejectedError);
    });
  });

  describe("CLI setup & doctor helpers", () => {
    it("accepts --target=opencode in parseTargetArgs", () => {
      expect(parseTargetArgs(["--target=opencode", "--target=bogus"])).toEqual({
        targets: ["opencode"],
        unknown: ["bogus"],
      });
    });

    it("reports silent null in doctor when OpenCode is not installed and no config exists", () => {
      expect(evaluateOpencodeCli("NOT_INSTALLED", true, false)).toBeNull();
      expect(checkOpencodeMcpConfigOutcome(homeDir)).toBeNull();
    });

    it("warns in doctor when opencode is only a Windows shim", () => {
      const outcome = evaluateOpencodeCli("INSTALLED_ON_PATH", false, false);
      expect(outcome?.status).toBe("warn");
      expect(outcome?.message).toMatch(/shim/i);
    });
  });
});
