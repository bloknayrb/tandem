import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkOpencodeMcpConfigOutcome,
  evaluateOpencodeCli,
} from "../../../src/cli/doctor-opencode.js";
import { parseTargetArgs } from "../../../src/cli/setup.js";
import { createOpenCodeAdapter } from "../../../src/server/acp/adapters/opencode.js";
import { applyConfigWithToken } from "../../../src/server/integrations/apply.js";
import { readExistingTandemEntries } from "../../../src/server/integrations/existing-config.js";
import {
  applyOpencodeConfig,
  detectOpencodeTarget,
  removeOpencodeConfigEntryForScrub,
  removeOpencodeTandemEntry,
  removeOpencodeTandemEntryOrThrow,
} from "../../../src/server/integrations/opencode-config.js";
import {
  ConfigRefusalError,
  PathRejectedError,
} from "../../../src/server/integrations/path-safety.js";
import { opencodeConfigTarget } from "../../../src/shared/integrations/client-config-paths.js";
import {
  detectOpencodeCli,
  resolveOpencodeLaunch,
} from "../../../src/shared/integrations/detect-opencode-cli.js";
import {
  projectOpencodeMcpEntry,
  readOpencodeTandemEntry,
} from "../../../src/shared/integrations/opencode-entry.js";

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

    // What each package ships as bin/opencode.exe until its install script runs.
    const placeholder = (pkg: string) =>
      `echo "Error: ${pkg}'s postinstall script was not run." >&2\nexit 1\n`;

    it.each(["@opencode/cli", "opencode-ai"])(
      "starts the program behind the shim that npm installs on Windows, once it is one: %s",
      (pkg) => {
        const npmDir = path.join(tmpRoot, "npm-global");
        const bin = path.join(npmDir, "node_modules", pkg, "bin");
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(npmDir, "opencode.cmd"), "@echo off\r\n");
        const later = path.join(tmpRoot, "later");
        fs.mkdirSync(later);
        fs.writeFileSync(path.join(later, "opencode.exe"), "MZ");
        const launch = (...dirs: string[]) =>
          resolveOpencodeLaunch({
            homeOverride: homeDir,
            pathOverride: dirs.join(path.delimiter),
            platformOverride: "win32",
          });

        fs.writeFileSync(path.join(bin, "opencode.exe"), placeholder(pkg));
        expect(launch(npmDir)).toEqual({
          command: null,
          knownUnstartable: true,
          unfinishedInstall: pkg,
        });
        expect(launch(npmDir, later).command).toBe(path.join(later, "opencode.exe"));

        fs.truncateSync(path.join(bin, "opencode.exe"), 2_000_000);
        expect(launch(npmDir, later)).toEqual({
          command: path.join(bin, "opencode.exe"),
          knownUnstartable: false,
        });
      },
    );

    it("an unfinished OpenCode 2 does not hide a finished OpenCode 1", () => {
      const bin = (pkg: string) => path.join(tmpRoot, "node_modules", pkg, "bin");
      for (const pkg of ["@opencode/cli", "opencode-ai"]) {
        fs.mkdirSync(bin(pkg), { recursive: true });
        fs.writeFileSync(path.join(bin(pkg), "opencode.exe"), placeholder(pkg));
      }
      fs.truncateSync(path.join(bin("opencode-ai"), "opencode.exe"), 2_000_000);
      fs.writeFileSync(path.join(tmpRoot, "opencode.cmd"), "@echo off\r\n");
      const launch = resolveOpencodeLaunch({
        homeOverride: homeDir,
        pathOverride: tmpRoot,
        platformOverride: "win32",
      });
      expect(launch.command).toBe(path.join(bin("opencode-ai"), "opencode.exe"));
    });

    it("a script behind the shim that is not npm's placeholder is only a shim", () => {
      const bin = path.join(tmpRoot, "node_modules", "opencode-ai", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "opencode.exe"), "#!/usr/bin/env node\n");
      fs.writeFileSync(path.join(tmpRoot, "opencode.cmd"), "@echo off\r\n");
      expect(
        resolveOpencodeLaunch({
          homeOverride: homeDir,
          pathOverride: tmpRoot,
          platformOverride: "win32",
        }),
      ).toEqual({ command: null, knownUnstartable: true });
    });

    // Execute bits do not exist on Windows, and this is what npm links there.
    describe.skipIf(process.platform === "win32")("npm's placeholder on macOS and Linux", () => {
      const probe = (...dirs: string[]) =>
        resolveOpencodeLaunch({
          homeOverride: homeDir,
          pathOverride: dirs.join(path.delimiter),
          platformOverride: "linux",
        });
      const install = (dir: string, text: string, mode = 0o755) => {
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, "opencode");
        fs.writeFileSync(file, text, { mode });
        return file;
      };
      const unfinished = {
        command: null,
        knownUnstartable: true,
        unfinishedInstall: "@opencode/cli",
      };

      it("is named, on PATH and in the home folder", () => {
        const dir = path.join(tmpRoot, "npm-bin");
        install(dir, placeholder("@opencode/cli"));
        expect(probe(dir)).toEqual(unfinished);
        install(path.join(homeDir, ".local", "bin"), placeholder("@opencode/cli"));
        expect(probe()).toEqual(unfinished);
      });

      it("does not hide a working one further along PATH", () => {
        const dir = path.join(tmpRoot, "npm-bin");
        install(dir, placeholder("@opencode/cli"));
        const works = install(path.join(tmpRoot, "later"), "#!/bin/sh\nexit 0\n");
        expect(probe(dir, path.dirname(works)).command).toBe(works);
      });

      it("a program that can be run but not read is still started", () => {
        const file = install(path.join(tmpRoot, "npm-bin"), "#!/bin/sh\nexit 0\n", 0o711);
        const read = vi.spyOn(fs, "readFileSync").mockImplementation(() => {
          throw new Error("EACCES");
        });
        try {
          expect(probe(path.dirname(file)).command).toBe(file);
        } finally {
          read.mockRestore();
        }
      });

      it("the managed agent says the install did not finish, with the command", async () => {
        const dir = path.join(tmpRoot, "npm-bin");
        install(dir, placeholder("@opencode/cli"));
        vi.stubEnv("PATH", dir);
        vi.stubEnv("TANDEM_OPENCODE_CMD", "");
        try {
          const launch = await createOpenCodeAdapter().resolveLaunch(
            {
              acpHandle: "acp_x",
              serverName: "tandem_x",
              agentName: "tandem",
              mcpUrl: "http://127.0.0.1:1/mcp",
              workdir: tmpRoot,
              env: process.env,
            },
            new AbortController().signal,
          );
          expect(launch).toMatchObject({
            code: "install-unfinished",
            detail: expect.stringContaining("npm install -g @opencode/cli@latest"),
          });
        } finally {
          vi.unstubAllEnvs();
        }
      });
    });

    it("rejects Windows .cmd shim as knownUnstartable", () => {
      const fakeBinDir = path.join(tmpRoot, "winbin");
      fs.mkdirSync(fakeBinDir, { recursive: true });
      fs.writeFileSync(path.join(fakeBinDir, "opencode.cmd"), "@echo off\r\n");

      const launch = resolveOpencodeLaunch({
        homeOverride: homeDir,
        pathOverride: fakeBinDir,
        platformOverride: "win32",
      });
      expect(launch).toEqual({ command: null, knownUnstartable: true });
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

    describe("beside the user's own settings", () => {
      const URL_ = "http://127.0.0.1:3479/mcp";
      let cfgPath: string;
      let jsoncPath: string;
      const opts = () => ({ allowedRoots: [tmpRoot], appDataDir });
      const apply = (authToken?: string, extra: { onlyIfPresent?: boolean } = {}) =>
        applyOpencodeConfig(cfgPath, { url: URL_, authToken, ...extra, ...opts() });
      const readJson = () => JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const refusal = async (run: Promise<unknown>): Promise<ConfigRefusalError> => {
        const err = await run.then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ConfigRefusalError);
        return err as ConfigRefusalError;
      };

      beforeEach(() => {
        const dir = path.join(homeDir, ".config", "opencode");
        fs.mkdirSync(dir, { recursive: true });
        cfgPath = path.join(dir, "opencode.json");
        jsoncPath = path.join(dir, "opencode.jsonc");
      });

      it("keeps enabled, timeout and other headers, and replaces only the token", async () => {
        const entry = {
          type: "remote",
          url: "http://127.0.0.1:1/mcp",
          enabled: false,
          timeout: 9000,
          headers: { "X-Mine": "1", authorization: "Bearer old" },
        };
        fs.writeFileSync(cfgPath, JSON.stringify({ model: "a/b", mcp: { tandem: entry } }));
        const res = await apply("new");
        expect(res.switchedOff).toBe(true);
        expect(readJson()).toEqual({
          model: "a/b",
          mcp: {
            tandem: {
              type: "remote",
              url: URL_,
              oauth: false,
              enabled: false,
              timeout: 9000,
              headers: { "X-Mine": "1", Authorization: "Bearer new" },
            },
          },
        });
        expect((await apply("new")).changed).toBe(false);
      });

      it("drops a former local entry's command, environment and cwd", async () => {
        const tandem = { type: "local", command: ["npx"], environment: { A: "1" }, cwd: "/x" };
        fs.writeFileSync(cfgPath, JSON.stringify({ mcp: { tandem } }));
        await apply();
        expect(readJson().mcp.tandem).toEqual({ type: "remote", url: URL_, oauth: false });
      });

      it("keeps a token the user routes through {env:NAME}", async () => {
        const headers = { Authorization: "Bearer {env:MY_TOKEN}" };
        fs.writeFileSync(cfgPath, JSON.stringify({ mcp: { tandem: { type: "remote", headers } } }));
        await apply("plain");
        expect(readJson().mcp.tandem.headers).toEqual(headers);
      });

      it("updates both forms when a file has both, so no old token stays", async () => {
        const old = { type: "remote", url: URL_, headers: { Authorization: "Bearer old" } };
        fs.writeFileSync(
          cfgPath,
          JSON.stringify({ mcp: { tandem: old, servers: { tandem: old } } }),
        );
        await apply("new");
        expect(fs.readFileSync(cfgPath, "utf8")).not.toContain("Bearer old");
      });

      it.each([
        [
          "the file OpenCode's first run creates",
          '{ "$schema": "https://opencode.ai/config.json" }',
        ],
        ["a commented file", '{\n // mine\n "model": "http://x//y", /* z */\n}\n'],
      ])("writes opencode.json beside an opencode.jsonc: %s", async (_name, text) => {
        fs.writeFileSync(jsoncPath, text);
        expect(readOpencodeTandemEntry(cfgPath)).toEqual({ status: "ok" });
        expect((await apply("t")).changed).toBe(true);
        expect(readJson().mcp.tandem.url).toBe(URL_);
        expect(fs.readFileSync(jsoncPath, "utf8")).toBe(text);
        expect(checkOpencodeMcpConfigOutcome(homeDir)?.status).toBe("pass");
      });

      it("accepts a matching Tandem entry in opencode.jsonc without writing", async () => {
        fs.writeFileSync(
          jsoncPath,
          `{ "mcp": { "tandem": { "type": "remote", "url": "${URL_}", }, } } // mine`,
        );
        expect(await apply("t")).toEqual({ changed: false });
        expect(fs.existsSync(cfgPath)).toBe(false);
        expect(checkOpencodeMcpConfigOutcome(homeDir)?.status).toBe("pass");
      });

      it("refuses, without printing a token, when opencode.jsonc has a different Tandem entry", async () => {
        const text = `{ "mcp": { "tandem": { "type": "remote", "url": "${URL_}", "headers": { "Authorization": "Bearer old" } } } }`;
        fs.writeFileSync(jsoncPath, text);
        const err = await refusal(apply("new-secret"));
        expect(err.reason).toBe("CONFIG_MANUAL_EDIT");
        expect(err.message).toContain("opencode.jsonc");
        expect(err.message).not.toMatch(/new-secret|Bearer/);
        expect(fs.existsSync(cfgPath)).toBe(false);
        expect(fs.readFileSync(jsoncPath, "utf8")).toBe(text);
      });

      it("refuses to rewrite an opencode.json with comments, and shows the entry to add", async () => {
        const text = '{\n // mine\n "mcp": {}\n}\n';
        fs.writeFileSync(cfgPath, text);
        expect(readOpencodeTandemEntry(cfgPath).manualEditFile).toBe("opencode.json");
        const err = await refusal(apply("new-secret"));
        expect(err.reason).toBe("CONFIG_MANUAL_EDIT");
        expect(err.message).toContain(URL_);
        expect(err.message).not.toMatch(/new-secret|Bearer/);
        expect(fs.readFileSync(cfgPath, "utf8")).toBe(text);
        expect(checkOpencodeMcpConfigOutcome(homeDir)?.message).toContain("comments");
      });

      it("tells the user to update, not add, an out-of-date entry in a commented opencode.json", async () => {
        const entry = `"tandem": { "type": "remote", "url": "${URL_}", "headers": { "Authorization": "Bearer old" } }`;
        fs.writeFileSync(cfgPath, `{ "mcp": { ${entry} } } // mine`);
        const err = await refusal(apply("new-secret"));
        expect(err.message).toContain("out of date");
        expect(err.message).not.toMatch(/Add this|new-secret|Bearer/);
      });

      it("names opencode.jsonc in doctor when its entry is unusable", () => {
        fs.writeFileSync(jsoncPath, '{ "mcp": { "tandem": null } }');
        const outcome = checkOpencodeMcpConfigOutcome(homeDir);
        expect(outcome?.message).toContain("opencode.jsonc");
        expect(outcome?.message).not.toContain("comments");
      });

      it("leaves no backup, and prunes none, when the file changed under the write", async () => {
        const dir = path.join(appDataDir, ".backups");
        const theirs = '{ "model": "c/d" }';
        fs.writeFileSync(cfgPath, '{ "model": "a/b" }');
        const run = apply("t");
        fs.writeFileSync(cfgPath, theirs);
        await expect(run).rejects.toThrow(/changed while/);
        expect(fs.readFileSync(cfgPath, "utf8")).toBe(theirs);
        expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
      });

      it("a file the OS won't read is not called bad JSON, and rotation ignores a jsonc with no visible entry", async () => {
        fs.mkdirSync(jsoncPath);
        const err = await apply("t").then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(ConfigRefusalError);
        expect(await apply("t", { onlyIfPresent: true })).toEqual({ changed: false, absent: true });
        expect(await removeOpencodeConfigEntryForScrub(cfgPath)).toEqual({
          status: "left-in-place",
          left: [jsoncPath],
        });
      });

      it("refuses an opencode.jsonc it cannot read rather than guessing", async () => {
        fs.writeFileSync(jsoncPath, "{ nope");
        expect((await refusal(apply())).reason).toBe("CONFIG_MALFORMED");
        expect(checkOpencodeMcpConfigOutcome(homeDir)?.message).toContain("opencode.jsonc");
      });

      it("reads the merged entry: opencode.jsonc wins, enabled:false survives from opencode.json", () => {
        fs.writeFileSync(
          cfgPath,
          JSON.stringify({
            mcp: { tandem: { type: "remote", url: "http://127.0.0.1:1/mcp", enabled: false } },
          }),
        );
        fs.writeFileSync(jsoncPath, JSON.stringify({ mcp: { tandem: { url: URL_ } } }));
        expect(readOpencodeTandemEntry(cfgPath)).toEqual({
          status: "ok",
          tandemEntry: { type: "remote", url: URL_ },
          disabled: true,
          manualEditFile: "opencode.jsonc",
        });
        expect(checkOpencodeMcpConfigOutcome(homeDir)?.message).toContain("switched off");
      });

      it("onlyIfPresent updates an existing entry and never adds one", async () => {
        expect(await apply("t", { onlyIfPresent: true })).toEqual({ changed: false, absent: true });
        expect(fs.existsSync(cfgPath)).toBe(false);
        await apply("t");
        expect((await apply("u", { onlyIfPresent: true })).changed).toBe(true);
        expect(readJson().mcp.tandem.headers.Authorization).toBe("Bearer u");
      });

      it("names every file a removal leaves behind", async () => {
        fs.writeFileSync(jsoncPath, `{ "mcp": { "tandem": { "url": "${URL_}" } } } // mine`);
        fs.writeFileSync(cfgPath, JSON.stringify({ mcp: { tandem: { url: URL_ } } }));
        const res = await removeOpencodeTandemEntry(cfgPath, opts());
        expect(res).toMatchObject({ changed: true, left: [jsoncPath] });
        expect(readJson()).toEqual({ mcp: {} });
        expect((await refusal(removeOpencodeTandemEntryOrThrow(cfgPath))).reason).toBe(
          "CONFIG_MANUAL_REMOVE",
        );
        expect(await removeOpencodeConfigEntryForScrub(cfgPath)).toEqual({
          status: "left-in-place",
          left: [jsoncPath],
        });
        fs.writeFileSync(cfgPath, "{ nope");
        expect(await removeOpencodeConfigEntryForScrub(cfgPath)).toEqual({
          status: "left-in-place",
          left: [cfgPath, jsoncPath],
        });
      });

      it("token rotation leaves an OpenCode the user never connected alone", async () => {
        const text = JSON.stringify({ model: "a/b" });
        fs.writeFileSync(cfgPath, text);
        expect(await applyConfigWithToken("new", { homeOverride: homeDir })).toEqual({
          updated: 0,
          errors: [],
          staleTokenTargets: [],
          unconnected: ["OpenCode"],
          tokenless: [],
        });
        expect(fs.readFileSync(cfgPath, "utf8")).toBe(text);
      });

      it("tells the wizard about a switched-off entry and a file only the user can edit", async () => {
        fs.writeFileSync(
          jsoncPath,
          `{ "mcp": { "tandem": { "type": "remote", "url": "${URL_}", "enabled": false } } }`,
        );
        const installs = await readExistingTandemEntries({ homeOverride: homeDir });
        expect(installs.find((i) => i.target.kind === "opencode")).toMatchObject({
          status: "ok",
          tandemDisabled: true,
          manualEditFile: "opencode.jsonc",
        });
      });
    });

    it("only the managed agent's adapter reads TANDEM_OPENCODE_CMD", async () => {
      vi.stubEnv("TANDEM_OPENCODE_CMD", path.join(tmpRoot, "nowhere", "opencode.cmd"));
      try {
        const probe = {
          homeOverride: homeDir,
          pathOverride: "",
          platformOverride: "win32" as const,
        };
        expect(resolveOpencodeLaunch(probe).knownUnstartable).toBe(false);
        const custom = path.join(tmpRoot, "custom-opencode");
        fs.writeFileSync(custom, "#!/bin/sh\necho 2.6.6\n", { mode: 0o755 });
        const exe = process.platform === "win32" ? `${custom}.exe` : custom;
        if (exe !== custom) fs.writeFileSync(exe, "MZ");
        vi.stubEnv("TANDEM_OPENCODE_CMD", exe);
        const launch = await createOpenCodeAdapter().resolveLaunch(
          {
            acpHandle: "acp_x",
            serverName: "tandem_x",
            agentName: "tandem",
            mcpUrl: "http://127.0.0.1:1/mcp",
            workdir: tmpRoot,
            env: process.env,
          },
          new AbortController().signal,
        );
        // Found by that variable; the stand-in cannot say its version on Windows.
        if (process.platform === "win32") expect(launch).toMatchObject({ code: "cli-unusable" });
        else expect(launch).toMatchObject({ ok: true, command: path.resolve(exe) });
      } finally {
        vi.unstubAllEnvs();
      }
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
      expect(parseTargetArgs(["--target=opencode", "--target=bogus"])).toMatchObject({
        targets: ["opencode"],
        unknown: ["bogus"],
      });
    });

    it("reports silent null in doctor when OpenCode is not installed and no config exists", () => {
      expect(evaluateOpencodeCli("NOT_INSTALLED")).toBeNull();
      expect(checkOpencodeMcpConfigOutcome(homeDir)).toBeNull();
    });

    it("warns in doctor when opencode is only a Windows shim", () => {
      const outcome = evaluateOpencodeCli("INSTALLED_ON_PATH", { knownUnstartable: true });
      expect(outcome?.status).toBe("warn");
      expect(outcome?.message).toMatch(/shim/i);
    });

    it("gives the command that finishes an npm install, wherever it was found", () => {
      for (const presence of ["INSTALLED_ON_PATH", "INSTALLED_NOT_ON_PATH"] as const) {
        const outcome = evaluateOpencodeCli(presence, {
          knownUnstartable: true,
          unfinishedInstall: "@opencode/cli",
        });
        expect(outcome?.status).toBe("warn");
        expect(outcome?.fix).toContain("--allow-scripts=@opencode/cli");
      }
    });
  });
});
