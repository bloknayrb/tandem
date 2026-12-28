import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emptyIntegrationsFile,
  type IntegrationsFile,
} from "../../../src/server/integrations/schema.js";
import { createIntegrationsStore } from "../../../src/server/integrations/storage.js";
import {
  childEnv,
  DESKTOP_ONLY_ENV_KEYS,
  launchedClaudeEnv,
  SIDECAR_SIGNAL_ENV_KEYS,
  TANDEM_SECRET_ENV_KEYS,
} from "../../../src/server/launcher/child-env.js";
import {
  attachChildStreamErrorHandlers,
  makeStdinGoneHandler,
} from "../../../src/server/launcher/child-streams.js";
import {
  saysNoConversation,
  sessionCwdMatches,
  shouldClearSession,
} from "../../../src/server/launcher/cli-results.js";
import { describePermissionDenials } from "../../../src/server/launcher/cli-verdicts.js";
import { createLineFramer } from "../../../src/server/launcher/line-framer.js";
import { resolveRouteCwd, resolveSafeCwd } from "../../../src/server/launcher/safe-cwd.js";
import { buildClaudeArgs, homeCwd } from "../../../src/server/launcher/spawn-args.js";
import { createSupervisor } from "../../../src/server/launcher/supervisor.js";
import { RESUME_CONFIRM_MS } from "../../../src/server/launcher/supervisor-timing.js";
import {
  CLAUDE_STREAM_JSON_FLAGS,
  TANDEM_CLASSIFIER_GATED_TOOLS,
  TANDEM_MCP_ALLOW_RULES,
  TANDEM_PREAPPROVED_TOOLS,
} from "../../../src/shared/launcher/claude-flags.js";
import {
  REAPER_NOT_FOUND_MARKER,
  SUPERVISOR_GREETING_PROMPT,
  SUPERVISOR_INITIAL_PROMPT,
  SUPERVISOR_WAKE_PROMPT,
} from "../../../src/shared/launcher/contract.js";
import { serializeUserTurn } from "../../../src/shared/launcher/stream-json-turn.js";
import { NETWORK_PATHS } from "../../helpers/unc-fixtures.js";

let tmpDir: string;
let savedClaudeCmd: string | undefined;

beforeEach(async () => {
  tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "supervisor-test-"));
  // The launcher resolves an absolute, startable command before every spawn
  // and spawns nothing without one (#2199). These tests are about everything
  // after that point, so they must not depend on whether the host running them
  // has a `claude` installed: node itself stands in (absolute, executable, on
  // every CI platform). The cases that need a missing CLI inject one.
  savedClaudeCmd = process.env.TANDEM_CLAUDE_CMD;
  process.env.TANDEM_CLAUDE_CMD = process.execPath;
});

afterEach(async () => {
  if (savedClaudeCmd === undefined) delete process.env.TANDEM_CLAUDE_CMD;
  else process.env.TANDEM_CLAUDE_CMD = savedClaudeCmd;
  await fs.promises.rm(tmpDir, { recursive: true, force: true });
});

async function writeIntegrations(file: IntegrationsFile): Promise<void> {
  const store = createIntegrationsStore(tmpDir);
  await store.write(file);
}

describe("supervisor.start — gating", () => {
  it("is a no-op when integrations.json does not exist", async () => {
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.start();
    expect(sup.status().running).toBe(false);
    await sup.stop();
  });

  it("is a no-op when no claude-code integration is configured", async () => {
    await writeIntegrations(emptyIntegrationsFile());
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.start();
    expect(sup.status().running).toBe(false);
    await sup.stop();
  });

  it("is a no-op when the only claude-code integration is apply=skip", async () => {
    const file: IntegrationsFile = {
      schemaVersion: 5,
      integrations: [
        {
          kind: "claude-code",
          id: "skip-me",
          label: "Skipped Claude",
          configPath:
            process.platform === "win32"
              ? "C:\\Users\\test\\.claude.json"
              : "/home/test/.claude.json",
          transport: "http",
          url: "http://127.0.0.1:3479/mcp",
          apply: "skip",
        },
      ],
    };
    await writeIntegrations(file);
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.start();
    expect(sup.status().running).toBe(false);
    // #2180: and it says so, rather than reading as a stopped Claude to restart.
    expect(sup.status()).toEqual({ running: false, configured: false });
    await sup.stop();
  });
});

describe("supervisor — no launchable integration (#2180)", () => {
  function claudeCode(): IntegrationsFile["integrations"][number] {
    return {
      kind: "claude-code",
      id: "cc",
      label: "Claude Code",
      configPath: path.join(tmpDir, "cc-config.json"),
      transport: "http",
      url: "http://127.0.0.1:3479/mcp",
      apply: "create",
    };
  }

  it("reports configured:false after a start finds nothing", async () => {
    await writeIntegrations(emptyIntegrationsFile());
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.start();
    expect(sup.status()).toEqual({ running: false, configured: false });
    await sup.stop();
  });

  it("guard: says nothing about configuration before any plan has run", () => {
    const sup = createSupervisor({ integrationsBase: tmpDir });
    expect(sup.status()).toEqual({ running: false });
  });

  it("relaunch and start-fresh report that nothing was spawned", async () => {
    await writeIntegrations(emptyIntegrationsFile());
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await expect(sup.relaunch()).resolves.toEqual({ spawned: false, why: "no-integration" });
    await expect(sup.startFresh()).resolves.toEqual({ spawned: false, why: "no-integration" });
    expect(sup.status().running).toBe(false);
    await sup.stop();
  });

  it("refreshConfigured picks up an entry written after boot, and starts nothing", async () => {
    await writeIntegrations(emptyIntegrationsFile());
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.start();
    expect(sup.status()).toEqual({ running: false, configured: false });

    await writeIntegrations({ schemaVersion: 5, integrations: [claudeCode()] });
    await sup.refreshConfigured();
    expect(sup.status()).toEqual({ running: false });
    await sup.stop();
  });

  it("refreshConfigured notices an entry that was removed", async () => {
    await writeIntegrations({ schemaVersion: 5, integrations: [claudeCode()] });
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.refreshConfigured();
    expect(sup.status()).toEqual({ running: false });

    await writeIntegrations(emptyIntegrationsFile());
    await sup.refreshConfigured();
    expect(sup.status()).toEqual({ running: false, configured: false });
  });
});

describe("supervisor — session persistence", () => {
  it("writes the session id on first spawn-fresh (verified via post-startFresh state)", async () => {
    // We can't fully exercise spawn without a real binary, but we can verify
    // that startFresh clears any existing session file.
    const sessionFile = path.join(tmpDir, "launcher-session.json");
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: "old-session" }), "utf8");
    expect(fs.existsSync(sessionFile)).toBe(true);

    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.startFresh();
    // No integration → start() is a no-op, but the clearSavedSession side
    // effect must have fired.
    expect(fs.existsSync(sessionFile)).toBe(false);
    await sup.stop();
  });
});

describe("sessionCwdMatches — a session is only resumable from its own directory", () => {
  it("treats a legacy session file (no recorded cwd) as a match", () => {
    // Assuming a mismatch would discard a live conversation on upgrade for
    // every user; assuming a match costs at most the one doomed resume that
    // was the unconditional behaviour before this gate existed.
    expect(sessionCwdMatches(undefined, "/home/u/project")).toBe(true);
  });

  it("matches an identical directory", () => {
    expect(sessionCwdMatches("/home/u/project", "/home/u/project")).toBe(true);
  });

  it("rejects a different directory", () => {
    // The case the whole gate exists for: `claude --resume <id>` here would
    // exit 1 with "No conversation found with session ID".
    expect(sessionCwdMatches("/home/u/project-a", "/home/u/project-b")).toBe(false);
  });

  it("rejects a parent or child of the saved directory", () => {
    expect(sessionCwdMatches("/home/u/project", "/home/u/project/docs")).toBe(false);
    expect(sessionCwdMatches("/home/u/project/docs", "/home/u/project")).toBe(false);
  });

  // Both branches run on every host. vitest runs on ubuntu-latest in CI, so a
  // `runIf(platform === "win32")` guard would leave the case-insensitive
  // compare — the branch that matters on the product's primary desktop
  // platform — verified nowhere but a maintainer's laptop.
  it("compares case-insensitively on win32", () => {
    expect(sessionCwdMatches("C:\\Users\\U\\Project", "c:\\users\\u\\project", "win32")).toBe(true);
  });

  it("compares case-sensitively off win32", () => {
    expect(sessionCwdMatches("/home/u/Project", "/home/u/project", "linux")).toBe(false);
    expect(sessionCwdMatches("/home/u/Project", "/home/u/project", "darwin")).toBe(false);
  });

  it("still rejects genuinely different directories on win32", () => {
    // The case-fold must not degrade into "always matches on Windows".
    expect(sessionCwdMatches("C:\\a\\project", "C:\\b\\project", "win32")).toBe(false);
  });
});

describe("homeCwd — the last-resort cwd is canonicalized like every other", () => {
  // `plan.cwd` is written verbatim into `launcher-session.json` and then
  // compared by `sessionCwdMatches`, whose contract is "both sides are
  // realpath'd". A raw `os.homedir()` breaks that on any host where $HOME is
  // reached through a symlink: the bare-restart spelling and the override
  // spelling of the same folder compare unequal, discarding a live
  // conversation — and oscillating, since a crash-restart and an explicit
  // restart land on different spellings.
  it.skipIf(process.platform === "win32")(
    "resolves a symlinked $HOME to its canonical path",
    () => {
      const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "home-real-")));
      const link = path.join(tmpDir, "home-link");
      fs.symlinkSync(real, link, "dir");
      const prev = process.env.HOME;
      try {
        // Node's os.homedir() prefers $HOME on POSIX.
        process.env.HOME = link;
        expect(homeCwd()).toBe(real);
        expect(homeCwd()).not.toBe(link);
      } finally {
        if (prev === undefined) delete process.env.HOME;
        else process.env.HOME = prev;
        fs.rmSync(real, { recursive: true, force: true });
      }
    },
  );

  it("falls back to the raw home when it does not resolve to a directory", () => {
    // The fallback branch is platform-independent, but the env var that steers
    // os.homedir() is not: POSIX prefers $HOME, Windows reads %USERPROFILE%.
    // Setting only HOME here made this pass on Ubuntu CI and fail on every
    // Windows dev machine — where `.husky/pre-push` runs the same suite.
    const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";
    const missing = path.join(tmpDir, "does-not-exist");
    const prev = process.env[homeVar];
    try {
      process.env[homeVar] = missing;
      expect(homeCwd()).toBe(missing);
    } finally {
      if (prev === undefined) delete process.env[homeVar];
      else process.env[homeVar] = prev;
    }
  });
});

describe("supervisor.stop — idempotency", () => {
  it("stop() is safe to call before start()", async () => {
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await expect(sup.stop()).resolves.toBeUndefined();
  });

  it("stop() is safe to call twice", async () => {
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.stop();
    await expect(sup.stop()).resolves.toBeUndefined();
  });
});

describe("supervisor.status", () => {
  it("returns {running:false} before start", () => {
    const sup = createSupervisor({ integrationsBase: tmpDir });
    expect(sup.status()).toEqual({ running: false });
  });
});

describe("supervisor — session id UUID-shape gate (security C1)", () => {
  it("ignores non-UUID sessionId in launcher-session.json (post-tamper / corruption)", async () => {
    const sessionFile = path.join(tmpDir, "launcher-session.json");
    // Attacker-supplied or corrupted value that's NOT a valid UUID.
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: "--config=/etc/evil" }), "utf8");

    // Without integration → start is a no-op, but exercising startFresh
    // verifies clearSavedSession runs and the bogus value is gone.
    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.startFresh();
    expect(fs.existsSync(sessionFile)).toBe(false);
    await sup.stop();
  });

  it("accepts a properly-shaped UUID v4 sessionId", async () => {
    // Write a real UUID — should pass the shape gate. We can't observe its
    // consumption without a real spawn, but the file should survive a no-op
    // start() (no integration → start short-circuits without touching the
    // session file).
    const sessionFile = path.join(tmpDir, "launcher-session.json");
    const validUuid = "550e8400-e29b-41d4-a716-446655440000";
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: validUuid }), "utf8");

    const sup = createSupervisor({ integrationsBase: tmpDir });
    await sup.start();
    expect(fs.existsSync(sessionFile)).toBe(true);
    const reread = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    expect(reread.sessionId).toBe(validUuid);
    await sup.stop();
  });
});

describe("resolveSafeCwd — path normalization (security I2)", () => {
  it("returns null for a non-absolute path", () => {
    expect(resolveSafeCwd("relative/path")).toBeNull();
    expect(resolveSafeCwd("./foo")).toBeNull();
    expect(resolveSafeCwd("..\\bar")).toBeNull();
  });

  it("returns null for a non-existent absolute path", () => {
    const fake = process.platform === "win32" ? "C:\\does\\not\\exist\\xyz" : "/does/not/exist/xyz";
    expect(resolveSafeCwd(fake)).toBeNull();
  });

  it("returns null when the path resolves to a file, not a directory", () => {
    const filePath = path.join(tmpDir, "regular-file.txt");
    fs.writeFileSync(filePath, "content");
    expect(resolveSafeCwd(filePath)).toBeNull();
  });

  it("returns the canonical path for a real directory", () => {
    const real = fs.realpathSync(tmpDir);
    expect(resolveSafeCwd(tmpDir)).toBe(real);
  });

  it.skipIf(process.platform !== "win32")("rejects Windows device namespace paths", () => {
    expect(resolveSafeCwd("\\\\?\\C:\\Windows")).toBeNull();
    expect(resolveSafeCwd("\\\\.\\C:\\")).toBeNull();
  });

  it.skipIf(process.platform !== "win32")("rejects UNC paths", () => {
    expect(resolveSafeCwd("\\\\server\\share\\folder")).toBeNull();
  });

  // #1417. The forward-slash UNC form was the gap: the hand-rolled screen this
  // replaced named `\\`, `\\?\` and `\\.\` but not `//`, and
  // `path.win32.isAbsolute("//attacker/share")` is true — so it passed the
  // screen and reached `realpath`, performing the SMB handshake that leaks an
  // NTLM hash. Reachable with no precondition from an HTTP request body via
  // `launcher/api-routes.ts` (`body.cwd`, `workingDirectory`) and from
  // `cwd-preview.ts` at tab-switch frequency.
  //
  // These deliberately do NOT skip off win32. The old screen was gated on
  // `process.platform === "win32"`, which meant a Linux or macOS server
  // accepted a UNC string, stored it, and handed it back to a Windows client
  // later. The check is now cross-platform, so the test is too — and on posix
  // `//attacker/share` really does clear `isAbsolute`, making this the branch
  // that has to catch it.
  // Asserts the syscall, not the return value — see `tests/helpers/unc-fixtures.ts`.
  // Here `null` came out either way, because `realpath` throws on a host that
  // does not answer; the hash is gone before the throw.
  it.each(NETWORK_PATHS)(
    "rejects %s (%s) WITHOUT touching the filesystem, on every platform",
    (_label, candidate) => {
      const realpathSync = vi.spyOn(fs, "realpathSync");
      const statSync = vi.spyOn(fs, "statSync");
      try {
        expect(resolveSafeCwd(candidate)).toBeNull();
        expect(realpathSync).not.toHaveBeenCalled();
        expect(statSync).not.toHaveBeenCalled();
      } finally {
        realpathSync.mockRestore();
        statSync.mockRestore();
      }
    },
  );

  it("rejects non-string input", () => {
    expect(resolveSafeCwd(undefined as unknown as string)).toBeNull();
    expect(resolveSafeCwd(null as unknown as string)).toBeNull();
    expect(resolveSafeCwd(42 as unknown as string)).toBeNull();
  });
});

describe("resolveRouteCwd — home-confined HTTP variant (PR 4b sec I1)", () => {
  it("rejects everything resolveSafeCwd rejects", () => {
    expect(resolveRouteCwd("relative/path")).toBeNull();
    expect(resolveRouteCwd("/does/not/exist/xyz")).toBeNull();
  });

  it("accepts a real directory inside the user's home", () => {
    // os.homedir() is the test process's home — we create a tmpdir inside it
    // for the home-confined check. Using the existing tmpDir would fail on
    // many CI environments where tmpDir is outside $HOME.
    const homeReal = fs.realpathSync(os.homedir());
    const inside = fs.mkdtempSync(path.join(homeReal, "route-cwd-test-"));
    try {
      const resolved = resolveRouteCwd(inside);
      expect(resolved).toBe(fs.realpathSync(inside));
    } finally {
      fs.rmSync(inside, { recursive: true, force: true });
    }
  });

  it("accepts the home directory itself", () => {
    const home = fs.realpathSync(os.homedir());
    expect(resolveRouteCwd(home)).toBe(home);
  });
});

describe("resolveRouteCwd — homeOverride seam (cross-platform determinism, #803 T7)", () => {
  /** Treat a tmpdir as "$HOME" so the home-confinement check is exercised
   * deterministically on every platform — no dependency on whether the
   * process's real $HOME happens to encompass `os.tmpdir()` (Windows CI
   * sometimes does, POSIX never does). Mirrors the `refreshExistingSkillIfStale`
   * homeOverride pattern in `src/server/integrations/apply.ts`. */
  let fakeHome: string;
  let outside: string;

  beforeEach(() => {
    fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fake-home-")));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "outside-home-")));
  });

  afterEach(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it("accepts the override home itself", () => {
    expect(resolveRouteCwd(fakeHome, { homeOverride: fakeHome })).toBe(fakeHome);
  });

  it("accepts a real directory inside the override home", () => {
    const inside = fs.realpathSync(fs.mkdtempSync(path.join(fakeHome, "child-")));
    expect(resolveRouteCwd(inside, { homeOverride: fakeHome })).toBe(inside);
  });

  it("rejects a real directory outside the override home", () => {
    // `outside` and `fakeHome` are siblings under os.tmpdir() — path.relative
    // produces "..something" so the rejection fires on every platform.
    expect(resolveRouteCwd(outside, { homeOverride: fakeHome })).toBeNull();
  });

  it("rejects when the override home doesn't exist (realpathSync throws)", () => {
    const ghost = path.join(os.tmpdir(), "does-not-exist-home-xyz-#803");
    const inside = fs.realpathSync(fs.mkdtempSync(path.join(fakeHome, "child-")));
    expect(resolveRouteCwd(inside, { homeOverride: ghost })).toBeNull();
  });

  it("still rejects everything resolveSafeCwd rejects when override is set", () => {
    expect(resolveRouteCwd("relative/path", { homeOverride: fakeHome })).toBeNull();
    expect(resolveRouteCwd("/does/not/exist/xyz", { homeOverride: fakeHome })).toBeNull();
  });
});

describe("supervisor — concurrent operation safety (security I4)", () => {
  it("concurrent stop() calls don't reject", async () => {
    const sup = createSupervisor({ integrationsBase: tmpDir });
    const results = await Promise.allSettled([sup.stop(), sup.stop(), sup.stop()]);
    for (const r of results) {
      expect(r.status).toBe("fulfilled");
    }
  });

  it("interleaved start/stop/startFresh resolves cleanly", async () => {
    const sup = createSupervisor({ integrationsBase: tmpDir });
    const results = await Promise.allSettled([
      sup.start(),
      sup.stop(),
      sup.startFresh(),
      sup.stop(),
    ]);
    for (const r of results) {
      expect(r.status).toBe("fulfilled");
    }
  });
});

describe("supervisor — early spawn-failure surfacing (Fix A)", () => {
  // A reaper that exists at check time but cannot be exec'd must surface a
  // REAPER_NOT_FOUND-marked rejection to the caller (relaunch/startFresh)
  // instead of resolving silently — `spawn()` reports exec failures
  // asynchronously, so before this fix the route returned `{ ok: true }`.
  //
  // os.tmpdir() is a directory: it passes the `existsSync` gate in
  // reaperPath() but cannot be executed. spawning it yields ENOENT on Windows
  // (verified on Node 24) and EACCES on POSIX — BOTH are in the wrapped set
  // {ENOENT, EACCES, EISDIR}, so the marker assertion is deterministic
  // cross-platform regardless of which code the OS reports.
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ["TANDEM_REAPER_PATH", "TANDEM_TAURI_SIDECAR", "NODE_ENV", "TANDEM_CLAUDE_CMD"];

  beforeEach(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    // Dev-override gate in reaperPath() requires NODE_ENV !== "production" AND
    // TANDEM_TAURI_SIDECAR !== "1" before it honors TANDEM_REAPER_PATH.
    process.env.NODE_ENV = "test";
    delete process.env.TANDEM_TAURI_SIDECAR;
    process.env.TANDEM_REAPER_PATH = os.tmpdir(); // exists, not executable
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  async function makeRunnableSupervisor(): Promise<ReturnType<typeof createSupervisor>> {
    // apply !== "skip" so readIntegration() returns it and buildPlan() yields a
    // plan, driving execution into spawnOnce().
    const file: IntegrationsFile = {
      schemaVersion: 5,
      integrations: [
        {
          kind: "claude-code",
          id: "active",
          label: "Active Claude",
          configPath:
            process.platform === "win32"
              ? "C:\\Users\\test\\.claude.json"
              : "/home/test/.claude.json",
          transport: "http",
          url: "http://127.0.0.1:3479/mcp",
          apply: "create",
        },
      ],
    };
    await writeIntegrations(file);
    return createSupervisor({ integrationsBase: tmpDir });
  }

  it("relaunch() rejects with the REAPER_NOT_FOUND marker when the reaper is unrunnable", async () => {
    const sup = await makeRunnableSupervisor();
    try {
      await expect(sup.relaunch(fs.realpathSync(os.homedir()))).rejects.toThrow(
        REAPER_NOT_FOUND_MARKER,
      );
    } finally {
      // stop() clears any restart timer the long-lived error handler scheduled
      // (EACCES path on POSIX) so no timer leaks past the test.
      await sup.stop();
    }
  });

  it("startFresh() also rejects with the REAPER_NOT_FOUND marker (sendUnexpected parity)", async () => {
    // breakerTripped is reset at the top of startFresh(), so a fresh supervisor
    // is not strictly required — but using one keeps the assertion isolated.
    const sup = await makeRunnableSupervisor();
    try {
      await expect(sup.startFresh(fs.realpathSync(os.homedir()))).rejects.toThrow(
        REAPER_NOT_FOUND_MARKER,
      );
    } finally {
      await sup.stop();
    }
  });
});

describe("shouldClearSession — resume-confirmation gate (issue #1169)", () => {
  /** A resumed, unconfirmed spawn the supervisor did not kill, first death. */
  const base = {
    startRefused: false,
    resuming: true,
    resumeConfirmed: false,
    commandedKill: false,
    noConversationFound: false,
    priorUncommandedDeaths: 0,
  };

  it("clears on a doomed resume while resuming and unconfirmed", () => {
    expect(shouldClearSession({ ...base, code: 1, noConversationFound: true })).toBe(true);
  });

  it("does NOT clear on signal kill (code = null) while resuming and unconfirmed", () => {
    // The reaper itself died by a signal (SIGKILL escalation, any Windows
    // kill). Kept whoever sent it, and however often.
    expect(shouldClearSession({ ...base, code: null })).toBe(false);
    expect(shouldClearSession({ ...base, code: null, priorUncommandedDeaths: 5 })).toBe(false);
  });

  it("does NOT clear when resumeConfirmed is true, even on non-zero exit", () => {
    // Claude ran long enough to confirm the session; a crash later should not
    // remove the session so the next restart can attempt another --resume.
    expect(shouldClearSession({ ...base, code: 1, resumeConfirmed: true })).toBe(false);
    expect(
      shouldClearSession({ ...base, code: 137, resumeConfirmed: true, priorUncommandedDeaths: 3 }),
    ).toBe(false);
  });

  it("does NOT clear on non-zero exit when not resuming (fresh spawn)", () => {
    expect(shouldClearSession({ ...base, code: 1, resuming: false })).toBe(false);
  });

  it("does NOT clear on clean exit (code = 0) while resuming and unconfirmed", () => {
    // User stopped Claude cleanly before the window elapsed — session is valid.
    expect(shouldClearSession({ ...base, code: 0 })).toBe(false);
  });

  // #2358 (comment 7202149262): the reaper survives a Restart on Linux and
  // relays Claude's signal death as `128 + signum`, so `code` is NOT null.
  it.each([
    [143, "SIGTERM — a Restart, forwarded by the reaper"],
    [137, "SIGKILL — the reaper's grace escalation"],
  ])("never clears on a relayed signal death the supervisor sent (code %i, %s)", (code) => {
    for (const prior of [0, 1, 7]) {
      expect(
        shouldClearSession({
          ...base,
          code,
          commandedKill: true,
          priorUncommandedDeaths: prior,
        }),
      ).toBe(false);
    }
  });

  it.each([
    [137, "the OOM killer"],
    [134, "a V8 abort"],
    [139, "a segfault"],
    [143, "an outside SIGTERM"],
  ])("keeps the session once on a relayed crash (code %i, %s), clears on the second", (code) => {
    expect(shouldClearSession({ ...base, code })).toBe(false);
    expect(shouldClearSession({ ...base, code, priorUncommandedDeaths: 1 })).toBe(true);
  });

  // `commandKill` records our kill whenever the reaper has not yet exited,
  // even when Claude already had: only 143 or 137 proves our kill ended it.
  // Any other code is Claude's own exit, which the kill merely raced.
  it.each([
    [134, "a V8 abort as we stopped it"],
    [139, "a segfault"],
    [1, "a doomed exit 1 racing a Restart"],
    [127, "the reaper's exec failure"],
    [5, "a Windows access violation's low byte"],
  ])(
    "a kill of ours that ended with another code is unexplained (code %i, %s): kept once, then cleared",
    (code) => {
      expect(shouldClearSession({ ...base, code, commandedKill: true })).toBe(false);
      expect(
        shouldClearSession({ ...base, code, commandedKill: true, priorUncommandedDeaths: 1 }),
      ).toBe(true);
    },
  );

  // No exit code is evidence that the conversation is missing, so every
  // unexplained exit gets the one retry. A false clear loses a live
  // conversation; a kept doomed session costs one retry.
  it.each([
    [127, "the reaper's exec failure: a missing CLI, not a missing conversation"],
    [128, "128 + 0 is no signal"],
    [193, "above 128 + SIGRTMAX, so no signal could produce it"],
    [5, "Windows 0xC0000005 (access violation), truncated to a byte"],
    [9, "Windows 0xC0000409 (stack buffer overrun), truncated"],
    [253, "Windows 0xC00000FD (stack overflow), truncated"],
    [2, "any other code"],
  ])(
    "keeps the session once on an unexplained exit (code %i, %s), clears on the second",
    (code) => {
      expect(shouldClearSession({ ...base, code })).toBe(false);
      expect(shouldClearSession({ ...base, code, priorUncommandedDeaths: 1 })).toBe(true);
    },
  );

  // #2358 S2 (Windows 11, Claude Code 2.1.332): a `taskkill`'d Claude exits 1,
  // the same code as a doomed --resume, so the code alone cannot tell them
  // apart. Claude's "No conversation found" message can.
  it("clears at once on Claude's no-conversation message, whatever the code", () => {
    for (const code of [1, 2, 134, 143, 255]) {
      for (const commandedKill of [false, true]) {
        expect(
          shouldClearSession({ ...base, code, commandedKill, noConversationFound: true }),
        ).toBe(true);
      }
    }
  });

  it("an exit 1 without the message is kept once, then cleared on the second", () => {
    expect(shouldClearSession({ ...base, code: 1 })).toBe(false);
    expect(shouldClearSession({ ...base, code: 1, priorUncommandedDeaths: 1 })).toBe(true);
  });

  it("the message changes nothing outside a resumed, unconfirmed, non-zero exit", () => {
    const said = { ...base, noConversationFound: true };
    expect(shouldClearSession({ ...said, code: null })).toBe(false);
    expect(shouldClearSession({ ...said, code: 0 })).toBe(false);
    expect(shouldClearSession({ ...said, code: 1, resumeConfirmed: true })).toBe(false);
    expect(shouldClearSession({ ...said, code: 1, resuming: false })).toBe(false);
  });
});

describe("saysNoConversation — a doomed --resume's own message (#2358 S2)", () => {
  const ID = "abcdef01-2222-4333-8444-5555555555ee";

  it.each([
    [`No conversation found with session ID: ${ID}`, "the measured text"],
    [`Error: No conversation found with session ID: ${ID}`, "a prefix"],
    [`\u001b[31mNo conversation found with session ID: ${ID}\u001b[0m`, "a colour code"],
    [`no conversation found with session id ${ID.toUpperCase()}`, "a change of case"],
    [`  [error] No conversation found with session ID: ${ID}`, "whitespace and a bracket label"],
    [`No conversation found with session ID "${ID}"`, "the id quoted, no colon"],
  ])("matches %j (%s)", (text) => {
    expect(saysNoConversation(text, ID)).toBe(true);
  });

  it.each([
    ["No conversation found with session ID: 99999999-2222-4333-8444-555555555555", "another id"],
    ["No conversation found with session ID", "no id at all"],
    [`Session ${ID} could not be loaded`, "other wording: falls back to the one retry"],
    [
      `I saw this in the log: [Claude] Output error: No conversation found with session ID: ${ID}`,
      "a quoted log line: the phrase mid-text",
    ],
    [
      `The launcher said "No conversation found with session ID: ${ID}" earlier`,
      "the phrase mid-sentence",
    ],
    [`The log says: No conversation found with session ID: ${ID}`, "a sentence, not a label"],
    [
      `No conversation found with session ID: 99999999-2222-4333-8444-555555555555 (current ${ID})`,
      "another id named, ours only later in the line",
    ],
  ])("does not match %j (%s)", (text) => {
    expect(saysNoConversation(text, ID)).toBe(false);
  });
});

describe("buildClaudeArgs — CLI argument vector (#1267)", () => {
  const SESSION = "550e8400-e29b-41d4-a716-446655440000";

  it("leads with the shared stream-json flag prefix", () => {
    const args = buildClaudeArgs({ sessionId: SESSION, resuming: false });
    expect(args.slice(0, CLAUDE_STREAM_JSON_FLAGS.length)).toEqual([...CLAUDE_STREAM_JSON_FLAGS]);
  });

  it("keeps --verbose — it is what makes the CLI emit the init handshake line", () => {
    // Without the init line there is no signal that stdin is ready, so the
    // bootstrap turn is written into a process that never reads it.
    expect(buildClaudeArgs({ sessionId: SESSION, resuming: false })).toContain("--verbose");
  });

  it("appends --session-id for a fresh spawn and never --resume", () => {
    const args = buildClaudeArgs({ sessionId: SESSION, resuming: false });
    expect(args.slice(-2)).toEqual(["--session-id", SESSION]);
    expect(args).not.toContain("--resume");
  });

  it("appends --resume for a resumed spawn and never --session-id", () => {
    const args = buildClaudeArgs({ sessionId: SESSION, resuming: true });
    expect(args.slice(-2)).toEqual(["--resume", SESSION]);
    expect(args).not.toContain("--session-id");
  });

  it("returns a fresh array — mutating the result cannot corrupt the shared prefix", () => {
    const args = buildClaudeArgs({ sessionId: SESSION, resuming: false });
    args.push("--injected");
    expect(buildClaudeArgs({ sessionId: SESSION, resuming: false })).not.toContain("--injected");
    expect([...CLAUDE_STREAM_JSON_FLAGS]).not.toContain("--injected");
  });

  it("never carries the dev-channels flag — it is inert under -p (#1266)", () => {
    // This is the only assertion in the suite that would fail if the flag came
    // back. Every other one here slices by CLAUDE_STREAM_JSON_FLAGS.length, so
    // they are green with it present *and* absent; the doc comment on the const
    // is prose, and prose is not a guard.
    //
    // Why it must stay gone: Claude Code parses the flag only inside an
    // `if (!isNonInteractiveSession)` branch, and `-p` is that mode — so it
    // registers nothing. Independently, #1266 measured that no turn results
    // under these flags even when the shim does receive the frame, which is why
    // the supervisor wakes the child over stdin instead.
    //
    // The flag remains correct for a hand-launched interactive session. This
    // pin is about the launcher's argv only.
    expect([...CLAUDE_STREAM_JSON_FLAGS]).not.toContain("--dangerously-load-development-channels");
    expect([...CLAUDE_STREAM_JSON_FLAGS]).not.toContain("server:tandem-channel");
    expect(buildClaudeArgs({ sessionId: SESSION, resuming: false })).not.toContain(
      "--dangerously-load-development-channels",
    );
  });
});

describe("buildClaudeArgs — the run files (#2358 PR 3a, R1.7)", () => {
  const SESSION = "550e8400-e29b-41d4-a716-446655440000";
  it("without run files it is master's vector exactly", () => {
    const plain = buildClaudeArgs({ sessionId: SESSION, resuming: false });
    expect(plain).not.toContain("--mcp-config");
    expect(plain).not.toContain("--settings");
    expect(buildClaudeArgs({ sessionId: SESSION, resuming: false }, undefined)).toEqual(plain);
  });

  it.each([false, true])(
    "with run files it names both paths, and the session flag stays last (resuming=%s)",
    (resuming) => {
      const args = buildClaudeArgs(
        { sessionId: SESSION, resuming },
        { mcpConfigPath: "/l/mcp.json", settingsPath: "/l/settings.json" },
      );
      const plain = buildClaudeArgs({ sessionId: SESSION, resuming });
      expect(args.slice(-2)).toEqual(plain.slice(-2));
      expect(args.slice(-6, -2)).toEqual([
        "--mcp-config",
        "/l/mcp.json",
        "--settings",
        "/l/settings.json",
      ]);
      expect(args).toHaveLength(plain.length + 4);
    },
  );
});

describe("buildClaudeArgs — explicit permission posture (#2286)", () => {
  const SESSION = "550e8400-e29b-41d4-a716-446655440000";
  const arms = [
    ["fresh", false],
    ["resume", true],
  ] as const;

  function valueAfter(args: string[], flag: string): string | undefined {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  }

  for (const [label, resuming] of arms) {
    it(`starts the ${label} arm in auto mode`, () => {
      const args = buildClaudeArgs({ sessionId: SESSION, resuming });
      expect(args.filter((a) => a === "--permission-mode")).toHaveLength(1);
      expect(valueAfter(args, "--permission-mode")).toBe("auto");
    });

    it(`pre-approves the narrow Tandem list under both server spellings on the ${label} arm, as ONE token`, () => {
      const args = buildClaudeArgs({ sessionId: SESSION, resuming });
      expect(args.filter((a) => a === "--allowedTools")).toHaveLength(1);
      const value = valueAfter(args, "--allowedTools");
      expect(value?.split(",")).toEqual([...TANDEM_MCP_ALLOW_RULES]);
      // The variadic parser must stop at the next `--` flag, so the session arm
      // follows the allow list directly.
      expect(args.indexOf("--allowedTools") + 2).toBe(args.length - 2);
    });
  }

  it("pins per-tool rules under both whole server names, and no wildcard (#2286 narrow grant)", () => {
    expect(TANDEM_MCP_ALLOW_RULES).toHaveLength(TANDEM_PREAPPROVED_TOOLS.length * 2);
    for (const tool of TANDEM_PREAPPROVED_TOOLS) {
      expect(TANDEM_MCP_ALLOW_RULES).toContain(`mcp__tandem__${tool}`);
      expect(TANDEM_MCP_ALLOW_RULES).toContain(`mcp__plugin_tandem_tandem__${tool}`);
    }
    for (const rule of TANDEM_MCP_ALLOW_RULES) expect(rule).not.toContain("*");
    for (const tool of TANDEM_CLASSIFIER_GATED_TOOLS) {
      expect(TANDEM_MCP_ALLOW_RULES.some((r) => r.endsWith(`__${tool}`))).toBe(false);
    }
  });

  it("never escalates past auto: no bypass, no prompt tool, no prompt routing", () => {
    for (const resuming of [false, true]) {
      const args = buildClaudeArgs({ sessionId: SESSION, resuming });
      for (const banned of [
        "--dangerously-skip-permissions",
        "bypassPermissions",
        "--permission-prompt-tool",
        "--permission-prompts",
        "--allow-dangerously-skip-permissions",
      ]) {
        expect(args).not.toContain(banned);
      }
    }
  });
});

describe("describePermissionDenials — the result envelope's refusals (#2286)", () => {
  it("is silent for an absent, empty or non-array field", () => {
    expect(describePermissionDenials(undefined)).toBeNull();
    expect(describePermissionDenials([])).toBeNull();
    expect(describePermissionDenials("x")).toBeNull();
    expect(describePermissionDenials({ tool_name: "x" })).toBeNull();
  });

  it("names the tools and never the tool input", () => {
    const line = describePermissionDenials([
      {
        tool_name: "mcp__tandem__tandem_status",
        tool_use_id: "t1",
        tool_input: { text: "SECRET-DOCUMENT-TEXT" },
      },
    ]);
    expect(line).toContain("mcp__tandem__tandem_status");
    expect(line).toContain("1 tool call");
    expect(line).not.toContain("SECRET-DOCUMENT-TEXT");
  });

  it("caps the list and counts the rest", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ tool_name: `tool_${i}` }));
    const line = describePermissionDenials(many) ?? "";
    expect(line).toContain("tool_4");
    expect(line).not.toContain("tool_5");
    expect(line).toContain("and 3 more");
  });

  it("cannot throw on hostile entries and sanitizes control characters", () => {
    const line = describePermissionDenials([
      null,
      7,
      { tool_name: 9 },
      { tool_name: "a\u001b[31mb" },
    ]);
    expect(line).toContain("(unnamed)");
    expect(line).not.toContain("\u001b");
  });
});

describe("serializeUserTurn — stdin envelope (#1267)", () => {
  it("emits exactly one newline-terminated JSON object", () => {
    const line = serializeUserTurn(SUPERVISOR_INITIAL_PROMPT);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: SUPERVISOR_INITIAL_PROMPT }] },
      isSynthetic: true,
    });
  });

  // #2627: every supervisor turn is Tandem's, so it must carry the top-level
  // marker. Nested under `message`, Claude Code ignores it.
  it("marks every supervisor prompt isSynthetic at the top level", () => {
    for (const text of [
      SUPERVISOR_INITIAL_PROMPT,
      SUPERVISOR_GREETING_PROMPT,
      SUPERVISOR_WAKE_PROMPT,
    ]) {
      const obj = JSON.parse(serializeUserTurn(text));
      expect(obj.isSynthetic).toBe(true);
      expect(obj.message).not.toHaveProperty("isSynthetic");
    }
  });
});

describe("createLineFramer — child stdout/stderr framing (#1267)", () => {
  function collect() {
    const lines: string[] = [];
    return { lines, framer: createLineFramer((l) => lines.push(l)) };
  }

  it("emits complete lines and withholds a trailing partial", () => {
    const { lines, framer } = collect();
    framer.push("alpha\nbeta\npar");
    expect(lines).toEqual(["alpha", "beta"]);
  });

  it("reassembles a line split across pushes", () => {
    const { lines, framer } = collect();
    framer.push('{"type":"sys');
    expect(lines).toEqual([]);
    framer.push('tem"}\n');
    expect(lines).toEqual(['{"type":"system"}']);
  });

  it("splits multiple lines glued into one push", () => {
    const { lines, framer } = collect();
    framer.push("a\nb\nc\n");
    expect(lines).toEqual(["a", "b", "c"]);
  });

  it("flush() emits a trailing line that never got its newline", () => {
    const { lines, framer } = collect();
    framer.push("no-terminator");
    expect(lines).toEqual([]);
    framer.flush();
    expect(lines).toEqual(["no-terminator"]);
  });

  it("flush() is a no-op when the buffer is empty, and does not re-emit", () => {
    const { lines, framer } = collect();
    framer.push("done\n");
    framer.flush();
    framer.flush();
    expect(lines).toEqual(["done"]);
  });

  it("preserves empty lines between messages (callers decide to skip them)", () => {
    const { lines, framer } = collect();
    framer.push("a\n\nb\n");
    expect(lines).toEqual(["a", "", "b"]);
  });

  it("round-trips a multi-byte character split across chunks when fed a setEncoding stream", async () => {
    // The framer takes strings, so the decoding half of the contract lives on
    // the stream. This pins BOTH halves against a real stream: `setEncoding`
    // holds the partial sequence back, the framer joins the halves, and the
    // original text survives. The negative control below is what makes this a
    // measurement rather than a restatement.
    const payload = `${JSON.stringify({ type: "system", subtype: "init", cwd: "café ✓" })}\n`;
    const bytes = Buffer.from(payload, "utf8");
    const splitAt = bytes.indexOf(0xc3); // lead byte of "é" — split after it
    expect(splitAt).toBeGreaterThan(0);

    const decoded = new PassThrough();
    decoded.setEncoding("utf8");
    const { lines, framer } = collect();
    decoded.on("data", (text: string) => framer.push(text));
    decoded.write(bytes.subarray(0, splitAt + 1));
    decoded.write(bytes.subarray(splitAt + 1));
    decoded.end();
    await once(decoded, "end");

    expect(lines).toEqual([payload.slice(0, -1)]);
    expect(JSON.parse(lines[0]).cwd).toBe("café ✓");
  });

  it("NEGATIVE CONTROL: per-chunk chunk.toString() corrupts the same input", async () => {
    // Documents exactly what `setEncoding("utf8")` buys, and proves the test
    // above is not vacuous. Note the corruption is U+FFFD inside a JSON string
    // — still parseable — which is precisely why no end-to-end supervisor test
    // can catch a `chunk.toString()` regression.
    const payload = `${JSON.stringify({ cwd: "café ✓" })}\n`;
    const bytes = Buffer.from(payload, "utf8");
    const splitAt = bytes.indexOf(0xc3);

    const raw = new PassThrough(); // no setEncoding
    const { lines, framer } = collect();
    raw.on("data", (chunk: Buffer) => framer.push(chunk.toString()));
    raw.write(bytes.subarray(0, splitAt + 1));
    raw.write(bytes.subarray(splitAt + 1));
    raw.end();
    await once(raw, "end");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("�");
    expect(JSON.parse(lines[0]).cwd).not.toBe("café ✓");
  });
});

describe("RESUME_CONFIRM_MS threshold constraint (issue #1169)", () => {
  it("is at least 30_000 ms — must safely exceed the longest observed --resume probe time (~6 s)", () => {
    // The old RESUME_GRACE_MS was 5_000, which was shorter than the ~6 s probe
    // time. Any value <= 6_000 would recreate the bug. We require >= 30_000 ms
    // (5× the observed probe time) as a meaningful safety margin. If you need
    // to reduce this constant, update the bound here with justification.
    expect(RESUME_CONFIRM_MS).toBeGreaterThanOrEqual(30_000);
  });
});

describe("circuit breaker — trip-time CLI diagnosis (#1268 follow-up)", () => {
  /**
   * The `it` timeout for every breaker test, and the poll deadline derived from
   * it (#2601). The poll waits on the supervisor's terminal state, not on a
   * fixed span, and its deadline sits strictly under the `it` timeout so the
   * timeout path still returns a snapshot and `stop()` still runs (a vitest
   * kill would skip `stop()`, leaking `TANDEM_REAPER_PATH` into the worker and
   * leaving the restart loop spawning).
   */
  const BREAKER_TEST_TIMEOUT_MS = 60_000;
  const BREAKER_POLL_MS = BREAKER_TEST_TIMEOUT_MS - 10_000;

  interface TripSnapshot {
    status: unknown;
    elapsedMs: number;
    lastAttempt: number | undefined;
    breakerLogged: boolean;
    tailLog: string[];
  }

  /**
   * Drives the REAL restart loop to the trip. `TANDEM_REAPER_PATH` points at
   * the Node binary, which spawns successfully and then exits non-zero when
   * handed the reaper's argv — an ordinary process exit, which is the only
   * path that reaches `scheduleRestart` (a missing reaper is ENOENT and trips
   * the breaker directly, with `binary-not-found`, without ever going through
   * the branch under test). Zeroed backoffs collapse the 1s/5s/30s ladder.
   */
  async function tripBreaker(probeCliUsable: () => boolean): Promise<{
    lastError: string | undefined;
    snapshot: TripSnapshot;
    stop: () => Promise<void>;
  }> {
    await writeIntegrations({
      schemaVersion: 5,
      integrations: [
        {
          kind: "claude-code",
          id: "active",
          label: "Active Claude",
          configPath:
            process.platform === "win32"
              ? "C:\\Users\\test\\.claude.json"
              : "/home/test/.claude.json",
          transport: "http",
          url: "http://127.0.0.1:3479/mcp",
          apply: "create",
        },
      ],
    });
    const prev = process.env.TANDEM_REAPER_PATH;
    process.env.TANDEM_REAPER_PATH = process.execPath;
    // The supervisor's own log is the only attempt counter: `status()` exposes
    // none, and a 25 ms poll undercounts `running` transitions of a child that
    // exits in a few milliseconds.
    const logLines: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logLines.push(args.map(String).join(" "));
    });
    const restore = () => {
      errSpy.mockRestore();
      if (prev === undefined) delete process.env.TANDEM_REAPER_PATH;
      else process.env.TANDEM_REAPER_PATH = prev;
    };
    const sup = createSupervisor({
      integrationsBase: tmpDir,
      probeCliUsable,
      restartBackoffsMs: [0],
    });
    try {
      const startedAt = Date.now();
      await sup.start();
      // Poll until the loop has actually stopped: not running, an error
      // recorded, and no restart queued. A transient `spawn-failed` with a
      // restart pending (the run-file read-back guard, e.g. a Windows
      // antivirus EBUSY) is not terminal and must not end the wait.
      const deadline = startedAt + BREAKER_POLL_MS;
      let status = sup.status();
      while (Date.now() < deadline) {
        status = sup.status();
        if (!status.running && status.lastError !== undefined && !status.restartPending) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const attempts = logLines
        .map((l) => /Restarting Claude in \d+ms \(attempt (\d+)\)/.exec(l))
        .filter((m): m is RegExpExecArray => m !== null);
      const snapshot: TripSnapshot = {
        status,
        elapsedMs: Date.now() - startedAt,
        lastAttempt: attempts.length > 0 ? Number(attempts[attempts.length - 1][1]) : undefined,
        breakerLogged: logLines.some((l) => l.includes("Circuit breaker tripped")),
        tailLog: logLines.filter((l) => l.includes("[Launcher]")).slice(-5),
      };
      return {
        lastError: status.running ? undefined : status.lastError,
        snapshot,
        stop: async () => {
          try {
            await sup.stop();
          } finally {
            restore();
          }
        },
      };
    } catch (err) {
      try {
        await sup.stop();
      } finally {
        restore();
      }
      throw err;
    }
  }

  it(
    "reports circuit-open when the CLI probe says the CLI is fine",
    async () => {
      // The crash-loop-with-a-working-install case: a stale --resume session, an
      // auth failure, OOM. Routing this to the wizard (which cannot clear the
      // breaker) is the #1268 defect this whole branch exists to fix.
      const r = await tripBreaker(() => true);
      try {
        expect(r.lastError, JSON.stringify(r.snapshot)).toBe("circuit-open");
      } finally {
        await r.stop();
      }
    },
    BREAKER_TEST_TIMEOUT_MS,
  );

  it(
    "reports cli-unusable when the CLI probe says the CLI is missing/unstartable",
    async () => {
      const r = await tripBreaker(() => false);
      try {
        expect(r.lastError, JSON.stringify(r.snapshot)).toBe("cli-unusable");
      } finally {
        await r.stop();
      }
    },
    BREAKER_TEST_TIMEOUT_MS,
  );

  it(
    "survives a probe that THROWS, and reports a plain crash loop",
    async () => {
      // The probe runs inside the child's "error"/"exit" handlers, which Node
      // calls synchronously from emit() with no try/catch in supervisor.ts. An
      // escaping throw is therefore not a failed diagnosis — it is an
      // uncaughtException, and index.ts exits the process for anything that is
      // not a known Hocuspocus error. The whole editor would die at the moment
      // the launcher was trying to explain itself.
      //
      // `probeCliUsable` is an injection seam, so its totality cannot be assumed
      // from the default implementation even after making that one total.
      //
      // Fails OPEN: a probe that could not run is not evidence the CLI is
      // missing, and "go install Claude Code" is the more alarming and less
      // recoverable claim to make wrongly.
      const r = await tripBreaker(() => {
        throw new Error("EACCES: permission denied, stat 'Z:\\offline-share\\claude.exe'");
      });
      try {
        expect(r.lastError, JSON.stringify(r.snapshot)).toBe("circuit-open");
      } finally {
        await r.stop();
      }
    },
    BREAKER_TEST_TIMEOUT_MS,
  );

  it(
    "probes once per trip, not once per restart attempt",
    async () => {
      // Pins the probe's POSITION: inside the trip branch, not in the body of
      // `scheduleRestart`. Hoisting it one level out makes this 12, verified by
      // running that mutation — a filesystem walk on every crash of a
      // restart-looping process is exactly the hot-path cost the design avoids.
      //
      // It does NOT pin `scheduleRestart`'s `if (breakerTripped) return` guard:
      // removing that guard leaves this test green, because a reaper that
      // spawns and then exits emits only "exit", never "error", so scheduleRestart
      // is entered once per crash here. That guard is defense-in-depth for the
      // case where both handlers fire for one spawn — which is what the file's
      // own `child === spawned` identity guards already anticipate — and it is
      // honestly untested rather than falsely claimed.
      let calls = 0;
      const r = await tripBreaker(() => {
        calls++;
        return true;
      });
      try {
        expect(r.lastError, JSON.stringify(r.snapshot)).toBe("circuit-open");
        expect(calls).toBe(1);
      } finally {
        await r.stop();
      }
    },
    BREAKER_TEST_TIMEOUT_MS,
  );
});

describe("attachChildStreamErrorHandlers — a child-stdin write error is a child exit, not a server crash (#1757)", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errSpy.mockRestore();
  });

  function makeErr(code?: string): NodeJS.ErrnoException {
    const err = new Error("boom") as NodeJS.ErrnoException;
    if (code !== undefined) err.code = code;
    return err;
  }

  function fakeChild() {
    return {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    };
  }

  function logText(): string {
    return errSpy.mock.calls.flat().join("\n");
  }

  it.each(["EOF", "EPIPE", "ERR_STREAM_DESTROYED", "EACCES", undefined] as Array<
    string | undefined
  >)("routes a stdin %s error to onChildGone exactly once and logs its code", (code) => {
    // A direct emit is synchronous by EventEmitter contract, which is what
    // the production path's onwriteError ultimately does. A bare PassThrough
    // never errors on its own (nothing writes to it), and a cb(err)-driven
    // Writable delivers asynchronously — so neither can drive this table.
    const child = fakeChild();
    const onGone = vi.fn();
    attachChildStreamErrorHandlers(child, onGone);
    const err = makeErr(code);
    child.stdin.emit("error", err);
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith(err);
    // err.code ?? err.name yields the generic token "Error" for a bare
    // Error, so the log line must carry the whole substring — a "does not
    // print undefined" assertion would be satisfied by almost any message.
    expect(logText()).toContain(`[Launcher] Claude stdin write failed (${code ?? "Error"})`);
  });

  it("reaches the handler again on a second stdin error (.on, not .once)", () => {
    const child = fakeChild();
    const onGone = vi.fn();
    attachChildStreamErrorHandlers(child, onGone);
    child.stdin.emit("error", makeErr("EPIPE"));
    child.stdin.emit("error", makeErr("EPIPE"));
    expect(onGone).toHaveBeenCalledTimes(2);
  });

  it("is reachable by the mechanism production actually uses — a real Writable whose write calls back with an error", async () => {
    // The only cb(err)-driven case in this suite, kept as the proof that the
    // seam is reachable through Writable's async onwriteError rather than only
    // through a synchronous test-body emit.
    const { Writable } = await import("node:stream");
    const err = makeErr("EPIPE");
    const stream = new Writable({
      write(_chunk, _encoding, cb) {
        cb(err);
      },
    });
    const onGone = vi.fn();
    attachChildStreamErrorHandlers({ stdin: stream, stdout: null, stderr: null }, onGone);
    stream.write("x");
    await new Promise((r) => setImmediate(r));
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith(err);
  });

  it("registers exactly one error listener on each of the three streams", () => {
    // The only registration pin: deleting the read-half loop takes two of the
    // three counts to 0 while every stdin-only assertion stays green.
    const child = fakeChild();
    attachChildStreamErrorHandlers(child, vi.fn());
    expect(child.stdin.listenerCount("error")).toBe(1);
    expect(child.stdout.listenerCount("error")).toBe(1);
    expect(child.stderr.listenerCount("error")).toBe(1);
  });

  it("logs and consumes stdout/stderr errors without calling onChildGone", () => {
    // A read error is not evidence the child stopped accepting writes, and
    // killing on one would be #1757 with the polarity reversed. The assertion
    // pins the read half's OWN text: copying the stdin message into the
    // stdout/stderr branch would pass a "code appears verbatim" check and then
    // let the end-to-end proximate detector be satisfied by a benign read error
    // instead of by the seam under test.
    const child = fakeChild();
    const onGone = vi.fn();
    attachChildStreamErrorHandlers(child, onGone);
    child.stdout.emit("error", makeErr("EPIPE"));
    child.stderr.emit("error", makeErr("EPIPE"));
    expect(onGone).not.toHaveBeenCalled();
    expect(logText()).toContain("[Launcher] Claude stdout error (EPIPE)");
    expect(logText()).not.toContain("stdin write failed");
  });

  it("keeps listening on the read halves after a first read error (.on, not .once)", () => {
    // The stdin half has its double-emit discriminator; the read halves need
    // the same, or a second stdout error reaches zero listeners and throws by
    // EventEmitter contract — #1757 verbatim, one stream over.
    const child = fakeChild();
    const onGone = vi.fn();
    attachChildStreamErrorHandlers(child, onGone);
    child.stdout.emit("error", makeErr("EPIPE"));
    child.stdout.emit("error", makeErr("EPIPE"));
    expect(onGone).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledTimes(2);
  });

  it("is a no-op when no stream is piped (stdio not pipe)", () => {
    // The shape Node hands back when stdio is not "pipe". Not a bare-null
    // child: the helper opens with `if (child.stdin)` and no null guard on
    // `child` itself, so attachChildStreamErrorHandlers(null, fn) throws and
    // cannot be a prescribed case without changing the shipped signature.
    expect(() =>
      attachChildStreamErrorHandlers({ stdin: null, stdout: null, stderr: null }, vi.fn()),
    ).not.toThrow();
  });

  it("lets a throwing onChildGone propagate — which is why the production callback wraps its kill in try/catch", () => {
    const child = fakeChild();
    const onGone = vi.fn(() => {
      throw new Error("boom");
    });
    attachChildStreamErrorHandlers(child, onGone);
    expect(() => child.stdin.emit("error", makeErr("EPIPE"))).toThrow("boom");
  });

  it("makeStdinGoneHandler kills a current live child with SIGTERM (the positive control)", () => {
    // Without this, makeStdinGoneHandler = () => () => {} passes every other
    // guard case: they all assert kill was NOT called. A SIGKILL substitution
    // is invisible here too — and to the end-to-end layer, since SIGKILL also
    // yields code === null — so the signal is pinned by exact-argument match.
    const kill = vi.fn();
    const handler = makeStdinGoneHandler({ exitCode: null, signalCode: null, kill }, () => true);
    handler(makeErr("EPIPE"));
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("makeStdinGoneHandler ignores an error from a superseded spawn", () => {
    const kill = vi.fn();
    const handler = makeStdinGoneHandler({ exitCode: null, signalCode: null, kill }, () => false);
    handler(makeErr("EPIPE"));
    expect(kill).not.toHaveBeenCalled();
  });

  it("makeStdinGoneHandler ignores an error for an already-exited child (documents intent — kill() there is a measured no-op)", () => {
    // Deleting the liveness guard breaks no prescribed case and changes no
    // behaviour: kill() on an exited child returns false without throwing, so
    // this case pins the guard's intent, not a behavioural kill it makes.
    const kill = vi.fn();
    const handler = makeStdinGoneHandler({ exitCode: 1, signalCode: null, kill }, () => true);
    handler(makeErr("EPIPE"));
    expect(kill).not.toHaveBeenCalled();
  });

  // #1868: `onKill` is how the supervisor counts a wake-delivery kill, so it
  // must fire exactly when THIS handler ends the child, and never past a guard.
  it("makeStdinGoneHandler tells onKill before it kills a current live child", () => {
    const order: string[] = [];
    const kill = vi.fn(() => {
      order.push("kill");
      return true;
    });
    const onKill = vi.fn(() => {
      order.push("onKill");
    });
    const handler = makeStdinGoneHandler(
      { exitCode: null, signalCode: null, kill },
      () => true,
      onKill,
    );
    handler(makeErr("EPIPE"));
    expect(order).toEqual(["onKill", "kill"]);
  });

  it("makeStdinGoneHandler does not tell onKill for a superseded or already-exited child", () => {
    const onKill = vi.fn();
    makeStdinGoneHandler(
      { exitCode: null, signalCode: null, kill: vi.fn() },
      () => false,
      onKill,
    )(makeErr("EPIPE"));
    makeStdinGoneHandler(
      { exitCode: 127, signalCode: null, kill: vi.fn() },
      () => true,
      onKill,
    )(makeErr("EPIPE"));
    expect(onKill).not.toHaveBeenCalled();
  });

  it("makeStdinGoneHandler survives a throwing kill — a throw inside a stream error emit is uncaughtException (#1757 with the fix nominally present)", () => {
    const kill = vi.fn().mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const handler = makeStdinGoneHandler({ exitCode: null, signalCode: null, kill }, () => true);
    expect(() => handler(makeErr("EPIPE"))).not.toThrow();
  });

  it("attaches the seam in spawnOnce as two bare statements above the bootstrap write", () => {
    // SUPERVISOR_SRC is not a repo constant — this IS a real statement.
    // Source order IS execution order here: the attach and the bootstrap write
    // are both straight-line statements in one function body, and the POSITION
    // (above the bootstrap write) is what covers the first write — a seam
    // placed beside the stdout/stderr listeners below it ships the exact hole
    // this pin exists to close while passing every behavioural case.
    //
    // Residual evasions this text pin cannot see, named so no later round
    // mistakes coverage for proof: a thunk forged behind an alias (so the
    // pinned `() => child === spawned` text is present but the wired callback
    // is `() => true`, killing the CURRENT child on a superseded spawn's late
    // error), a `const child = spawned;` shadowing `child` inside spawnOnce
    // (making the pinned text byte-identical and permanently true), both
    // pinned lines — correctly indented, adjacent, above the bootstrap index —
    // inside a sibling helper declared in createSupervisor and never called
    // (green on uniqueness, indentation, adjacency, ordering and both text
    // pins while #1757 is fully alive), moving the bootstrap write itself into
    // a helper (so the ordering index compares against a stale line), and a
    // SIGKILL-for-SIGTERM substitution (invisible here and to the POSIX-only
    // end-to-end layer, which sees code === null either way). On Windows, where
    // the end-to-end layer does not run, only reading covers these.
    // `spawnOnce` is `launcher/supervisor/spawn.ts` since the split (tech-debt
    // D4 step 1); its locals shared with the handlers are fields of the
    // per-spawn state `sp`, and the supervisor's own of `sup`.
    const SUPERVISOR_SRC = fileURLToPath(
      new URL("../../../src/server/launcher/supervisor/spawn.ts", import.meta.url),
    );
    const src = fs.readFileSync(SUPERVISOR_SRC, "utf8");
    const line = src.split("\n").find((l) => /^\s*attachChildStreamErrorHandlers\(/.test(l));
    expect(line, "the call must be a bare statement, not nested or conditional").toBeDefined();
    // Same indentation as `sup.child = sp.spawned;` — kills nesting under any if/try block.
    expect(line!.match(/^\s*/)![0]).toBe(
      src
        .split("\n")
        .find((l) => /^\s*sup\.child = sp\.spawned;/.test(l))!
        .match(/^\s*/)![0],
    );
    // NOT `src.indexOf("attachChildStreamErrorHandlers(")` — that matches the
    // helper's import (its declaration is in child-streams.ts), so the forbidden placement
    // (the call moved below the bootstrap write) still measures GREEN.
    // Compare LINE INDICES of the two statements, using `line` above.
    const lines = src.split("\n");
    const callIdx = lines.findIndex((l) => /^\s*attachChildStreamErrorHandlers\(/.test(l));
    // `findIndex` takes the FIRST match and a COMMENT matches as readily as
    // the statement, so anchor on a statement shape and require uniqueness, or
    // `callIdx < bootIdx` reds against a correct implementation.
    const bootMatches = lines.filter((l) =>
      /^\s*sendTurn\(sup, sp, SUPERVISOR_INITIAL_PROMPT\)/.test(l),
    );
    expect(bootMatches, "the bootstrap write must be a single bare statement").toHaveLength(1);
    const bootIdx = lines.findIndex((l) =>
      /^\s*sendTurn\(sup, sp, SUPERVISOR_INITIAL_PROMPT\)/.test(l),
    );
    expect(callIdx, "the attach call statement must exist").toBeGreaterThanOrEqual(0);
    expect(bootIdx, "the bootstrap write must exist").toBeGreaterThanOrEqual(0);
    expect(callIdx).toBeLessThan(bootIdx);
    // A correctly-indented decoy near `child = spawned;` passes everything
    // above while the REAL attach sits below the bootstrap write. Uniqueness.
    expect(lines.filter((l) => /^\s*attachChildStreamErrorHandlers\(/.test(l))).toHaveLength(1);
    // The single-line call form is exactly 100 characters at this indent and
    // biome rewraps it across four lines, which no source-order pin can match
    // — so the handler is bound to a const first, and these pin TWO short
    // formatter-stable lines. Indentation is asserted separately from text:
    // the text pins compare TRIMMED lines, since a raw-line comparison against
    // an unindented literal is red against a correct 4-space implementation.
    const bindIdx = lines.findIndex((l) => /^\s*sp\.onStdinGone = /.test(l));
    expect(bindIdx, "the handler must be bound to a const first").toBeGreaterThanOrEqual(0);
    // Since the split the bind takes the state objects and biome wraps it over
    // five lines, so "adjacent" is: the attach call is the very next statement,
    // with nothing between the bind's closing line and it.
    const bind = lines.slice(bindIdx, callIdx).map((l) => l.trim());
    expect(bind, "the two statements must be adjacent").toEqual([
      "sp.onStdinGone = makeStdinGoneHandler(",
      "sp.spawned,",
      "() => sup.child === sp.spawned,",
      "() => markDeliveryKill(sup, sp),",
      ");",
    ]);
    const childIndent = lines
      .find((l) => /^\s*sup\.child = sp\.spawned;/.test(l))!
      .match(/^\s*/)![0];
    expect(lines[bindIdx].match(/^\s*/)![0]).toBe(childIndent);
    expect(lines[callIdx].trim()).toBe(
      "attachChildStreamErrorHandlers(sp.spawned, sp.onStdinGone);",
    );
    // `sp.spawned` and `sp.onStdinGone` are each assigned once, here (the
    // layers test holds that for every once-assigned field of a spawn's state),
    // so the names in the two statements are this spawn's child and handler.
    expect(src.match(/\bsp\.spawned = /g)).toHaveLength(1);
    expect(src.match(/\bsp\.onStdinGone = /g)).toHaveLength(1);
    // Even an exact text pin cannot see a thunk forged behind an alias; the
    // POSIX-only end-to-end Case 1 is what catches `() => true`.
  });
});

/**
 * #1787 review — the desktop's app-data root must not be inherited by the
 * auto-launched session.
 *
 * `sidecar_env_pairs` (`src-tauri/src/sidecar.rs`) sets `TANDEM_APP_DATA_DIR`
 * and `TANDEM_DATA_DIR` on the sidecar child, and `tauri-plugin-shell` never
 * calls `env_clear()`, so with `env: process.env` here they reached the
 * launched Claude Code and every command run inside it. An npm `tandem` in that
 * session then resolved the DESKTOP's root, derived `flavor: "npm"` from argv,
 * read a `"desktop"` stamp and exited 1 — while `refusalMessage` told the user
 * to set a variable they never set and could not see. `tandem doctor` and
 * `tandem setup --apply` read and wrote that root for the same reason.
 *
 * That is the same inheritance that already disqualified `TANDEM_TAURI_SIDECAR`
 * as the provenance discriminant; the fix there was applied to the flavor but
 * not to the directory it is compared against.
 */
describe("childEnv — the launched session must not inherit the desktop's app-data root", () => {
  it("strips both desktop-only variables", () => {
    const env = childEnv({
      PATH: "/usr/bin",
      TANDEM_APP_DATA_DIR: "/desktop/app-data",
      TANDEM_DATA_DIR: "/desktop/app-data",
    });
    expect(env.TANDEM_APP_DATA_DIR).toBeUndefined();
    expect(env.TANDEM_DATA_DIR).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });

  // A copy, never a mutation: this server still needs both for its own
  // `resolveAppDataDir()`.
  it("does not mutate the environment it was given", () => {
    const base = { TANDEM_APP_DATA_DIR: "/desktop/app-data" };
    childEnv(base);
    expect(base.TANDEM_APP_DATA_DIR).toBe("/desktop/app-data");
  });

  /**
   * #1822 item 4: Tandem's own secrets stay out of the launched session, and
   * the rest of the user's environment survives. The three survivors are what
   * kill an allowlist rewrite — `SOME_USER_TOOL_CONFIG` stands for everything
   * no allowlist would think to name.
   */
  it("strips Tandem's secrets and keeps the user's environment", () => {
    const env = childEnv(
      {
        TANDEM_AUTH_TOKEN: "tok",
        CLAUDE_PLUGIN_OPTION_AUTH_TOKEN: "tok",
        TANDEM_SENTRY_DSN: "https://k@example.invalid/1",
        TANDEM_OWNER_HANDLE: `th_${"h".repeat(32)}`,
        TANDEM_OWNER_HANDLE_URL: "http://127.0.0.1:3479",
        PATH: "/usr/bin",
        HTTPS_PROXY: "http://proxy.invalid:8080",
        SOME_USER_TOOL_CONFIG: "keep-me",
      },
      [],
    );
    expect(env.TANDEM_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_PLUGIN_OPTION_AUTH_TOKEN).toBeUndefined();
    expect(env.TANDEM_SENTRY_DSN).toBeUndefined();
    expect(env.TANDEM_OWNER_HANDLE).toBeUndefined();
    expect(env.TANDEM_OWNER_HANDLE_URL).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HTTPS_PROXY).toBe("http://proxy.invalid:8080");
    expect(env.SOME_USER_TOOL_CONFIG).toBe("keep-me");
  });

  /**
   * #2358 PR 3a (R5.1, Ruling I): the owner handle and the launcher's URL
   * variable are stripped unconditionally — flag on and flag off alike — so
   * nothing but the launcher's own `--mcp-config` entry can supply either.
   */
  it.each(["", "1"])(
    "strips the owner handle and its URL variable (TANDEM_OWNERSHIP=%j)",
    (flag) => {
      vi.stubEnv("TANDEM_OWNERSHIP", flag);
      try {
        const env = childEnv(
          {
            TANDEM_OWNER_HANDLE: `th_${"h".repeat(32)}`,
            TANDEM_OWNER_HANDLE_URL: "http://x",
            A: "1",
          },
          [],
        );
        expect(env).toEqual({ A: "1" });
        expect(TANDEM_SECRET_ENV_KEYS).toEqual(
          expect.arrayContaining(["TANDEM_OWNER_HANDLE", "TANDEM_OWNER_HANDLE_URL"]),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  /**
   * #2479: the desktop shell's one-shot start-up signals are this server's
   * alone. `TANDEM_TAURI_SIDECAR` stays inherited, so a kept
   * `TANDEM_DEFER_LAUNCHER` would defer the launcher of a `tandem` started
   * from the session's shell, and a kept `TANDEM_OPEN_FILE` would reopen the
   * cold-start document there. The port variables are pinned as survivors:
   * this strip is the two signals, not a general `TANDEM_*` sweep.
   */
  it("strips the sidecar's one-shot start-up signals and nothing beside them", () => {
    const env = childEnv(
      {
        TANDEM_OPEN_FILE: "/home/u/Documents/private.md",
        TANDEM_DEFER_LAUNCHER: "1",
        TANDEM_TAURI_SIDECAR: "1",
        TANDEM_PORT: "3478",
        TANDEM_MCP_PORT: "3479",
        SOME_USER_TOOL_CONFIG: "keep-me",
      },
      [],
    );
    expect(env).toEqual({
      TANDEM_TAURI_SIDECAR: "1",
      TANDEM_PORT: "3478",
      TANDEM_MCP_PORT: "3479",
      SOME_USER_TOOL_CONFIG: "keep-me",
    });
    expect([...SIDECAR_SIGNAL_ENV_KEYS]).toEqual(["TANDEM_OPEN_FILE", "TANDEM_DEFER_LAUNCHER"]);
  });

  /**
   * Win32 reads environment names without regard to case, so a secret or a
   * start-up signal the user spelled in mixed case is still that variable.
   * `{ ...process.env }` keeps the spelling, so the Windows strip must match
   * case-insensitively; on POSIX a differently-cased name is a different
   * variable and must survive.
   */
  it("strips every listed key regardless of case on Windows, and only exact names elsewhere", () => {
    const base = {
      tandem_auth_token: "tok",
      Tandem_Owner_Handle: "th_x",
      tandem_open_file: "/home/u/Documents/private.md",
      Tandem_App_Data_Dir: "C:\\x",
      Node_Env: "production",
      Path: "C:\\Windows",
      SOME_USER_TOOL_CONFIG: "keep-me",
    };
    const sidecarArgv = ["node", "server.js", "--tauri-sidecar"];
    expect(childEnv(base, sidecarArgv, "win32")).toEqual({
      Path: "C:\\Windows",
      SOME_USER_TOOL_CONFIG: "keep-me",
    });
    expect(childEnv(base, sidecarArgv, "linux")).toEqual({
      ...base,
    });
    // Positive anchor: the exact upper-case names go on every platform.
    expect(childEnv({ TANDEM_AUTH_TOKEN: "tok", PATH: "/bin" }, [], "linux")).toEqual({
      PATH: "/bin",
    });
  });

  /** The managed agents start from `childEnv`, so the variable must not be in it (#2339). */
  it("asks only the launched Claude to report a refused start", () => {
    const base = { TANDEM_AUTH_TOKEN: "tok", PATH: "/bin" };
    expect(childEnv(base, [])).toEqual({ PATH: "/bin" });
    expect(launchedClaudeEnv(base, [])).toEqual({
      PATH: "/bin",
      CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
    });
  });

  /**
   * #1822 item 6 sets `NODE_ENV=production` on the packaged sidecar. Inherited
   * by the launched Claude it would make an `npm install` skip devDependencies,
   * so the sidecar strips it — keyed on argv, which grandchildren do not
   * inherit.
   */
  it("strips NODE_ENV when this process is the Tauri sidecar", () => {
    const env = childEnv({ NODE_ENV: "production" }, ["node", "server.js", "--tauri-sidecar"]);
    expect("NODE_ENV" in env).toBe(false);
  });

  /**
   * The inherited `TANDEM_TAURI_SIDECAR` is not provenance: an npm `tandem` run
   * inside an auto-launched session carries it. Keying the strip on it would
   * silently drop that user's own `NODE_ENV`.
   */
  it("keeps NODE_ENV outside the sidecar, even with TANDEM_TAURI_SIDECAR inherited", () => {
    const env = childEnv({ NODE_ENV: "production", TANDEM_TAURI_SIDECAR: "1" }, ["node", "tandem"]);
    expect(env.NODE_ENV).toBe("production");
  });

  /**
   * `TANDEM_TAURI_SIDECAR` stays. Its consumers read it as a soft "am I under
   * the desktop app" hint and nothing keys a destructive decision on it, so
   * removing it here would be a behaviour change outside this fix — and the
   * provenance decisions that matter already come from argv. Pinned so the list
   * cannot quietly widen.
   */
  it("leaves TANDEM_TAURI_SIDECAR alone", () => {
    expect(childEnv({ TANDEM_TAURI_SIDECAR: "1" }).TANDEM_TAURI_SIDECAR).toBe("1");
    expect(DESKTOP_ONLY_ENV_KEYS).toEqual(["TANDEM_APP_DATA_DIR", "TANDEM_DATA_DIR"]);
  });

  /**
   * The call-site pin. `launchedClaudeEnv` passing its own unit test says
   * nothing about the spawn using it, and `env: process.env` is exactly what
   * a later edit would restore without noticing.
   */
  it("is what spawnOnce hands the child", () => {
    const dir = fileURLToPath(new URL("../../../src/server/launcher/", import.meta.url));
    const source = fs.readFileSync(path.join(dir, "supervisor", "spawn.ts"), "utf8");
    expect(source).toContain("env: launchedClaudeEnv(),");
    // No file of the launcher, at any depth, hands a child the server's own environment.
    const all = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) =>
      f.endsWith(".ts"),
    );
    expect(all.length).toBeGreaterThan(30);
    for (const file of all) {
      expect(fs.readFileSync(path.join(dir, file), "utf8"), file).not.toContain(
        "env: process.env,",
      );
    }
  });
});
