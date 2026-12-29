/**
 * The launcher's half of the owner handle, through the REAL spawn path (#2358
 * PR 3a, Requirements 1 and 4; Rulings D4, D11, D14, M): `createSupervisor`
 * with `spawn` unmocked and `stub-claude-cli.cjs` as the child, as
 * `stream-json-protocol.test.ts` runs it. The stub reads the run files from
 * the paths in ITS OWN argv and records what it found, so a supervisor that
 * wrote one path and passed another fails here.
 *
 * Flag on for the whole file, except the dark block at the end. The chain
 * through the real bridge and server is owner-handle-chain.test.ts.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TandemEvent } from "../../../src/server/events/types.js";
import type { IntegrationsFile } from "../../../src/server/integrations/schema.js";
import { createIntegrationsStore } from "../../../src/server/integrations/storage.js";
import { childEnv } from "../../../src/server/launcher/child-env.js";
import {
  deleteRunFile,
  listInstalledTandemPluginKeys,
  type PluginListExec,
  RUN_FILE_READ_BACK_REASONS,
  RUN_FILE_SWEEP_AGE_MS,
  type RunFileAcl,
  TANDEM_PLUGIN_KEY_MAX_LENGTH,
} from "../../../src/server/launcher/run-files.js";
import { buildClaudeArgs } from "../../../src/server/launcher/spawn-args.js";
import { createSupervisor as createRealSupervisor } from "../../../src/server/launcher/supervisor.js";
import {
  LicenseRefusedError,
  RunFileGuardError,
  type Supervisor,
} from "../../../src/server/launcher/supervisor-types.js";
import type { AiRefusal } from "../../../src/server/license/ai-refusal.js";
import {
  judgeBind,
  ownerHandleBindSnapshotForTests,
  resetOwnerHandleBindForTests,
} from "../../../src/server/sessions/owner-handle-bind.js";
import { CLAUDE_STREAM_JSON_FLAGS } from "../../../src/shared/launcher/claude-flags.js";
import { REAPER_NOT_FOUND_MARKER } from "../../../src/shared/launcher/contract.js";

/**
 * #2440: a barrier around each `writeRunFile` call, armed only inside the
 * cases that set `hook`; a plain pass-through otherwise. State lives in
 * `vi.hoisted` because the mock factory below is hoisted above everything.
 */
const barrier = vi.hoisted(() => ({
  hook: null as null | ((kind: "mcp" | "settings", run: () => Promise<string>) => Promise<string>),
}));

// The stop bound's test makes one deletion hang; every other test gets the
// real `deleteRunFile` through this pass-through. `writeRunFile` goes through
// the #2440 barrier above, a pass-through unless a case arms it.
vi.mock(import("../../../src/server/launcher/run-files.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    deleteRunFile: vi.fn(actual.deleteRunFile),
    // A plain function, not `vi.fn`: a spy attaches its own handler to the
    // promise it returns (to record `settledResults`), which would hide the
    // unhandled rejection the both-failing case exists to catch.
    writeRunFile: (...args: Parameters<typeof actual.writeRunFile>) => {
      const hook = barrier.hook;
      if (!hook) return actual.writeRunFile(...args);
      return hook(args[1], () => actual.writeRunFile(...args));
    },
  };
});

/** Resolves when `probe` holds, or after `ms` regardless (the fallback that
 * keeps a sequential build from deadlocking a spawn or hanging teardown). */
async function until(probe: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!probe() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB_SOURCE = path.join(HERE, "stub-claude-cli.cjs");
const HANDLE_RE = /^th_[A-Za-z0-9_-]{32}$/;
const NO_ACL: RunFileAcl = {
  assertOwned: async () => {},
  lockDir: async () => {},
  verifyNoBroadAce: async () => {},
};
const REFUSAL: AiRefusal = {
  error: "LICENSE_REQUIRED",
  kind: "unlicensed",
  message: "Tandem is unlicensed, so its AI features are turned off.",
};
const ENV_KEYS = [
  "TANDEM_REAPER_PATH",
  "TANDEM_TAURI_SIDECAR",
  "NODE_ENV",
  "TANDEM_CLAUDE_CMD",
  "TANDEM_STUB_CLAUDE_RECORD_DIR",
  "TANDEM_STUB_CLAUDE_EXIT_DELAY_MS",
] as const;
const POSIX = process.platform !== "win32";

let tmpDir: string;
let spawnDir: string;
let recordDir: string;
let bridgeScript: string;
const savedEnv: Record<string, string | undefined> = {};
const supervisors: Supervisor[] = [];

interface SpawnRecord {
  pid: number;
  claudeArgs: string[];
  startupFailureResults?: string;
}
interface RunFilesRecord {
  pid: number;
  mcpConfigPath?: string;
  settingsPath?: string;
  sessionId?: string;
  mcp?: {
    ok: boolean;
    value?: {
      mcpServers: { tandem: { command: string; args: string[]; env: Record<string, string> } };
    };
  };
  settings?: { ok: boolean; value?: { enabledPlugins: Record<string, boolean> } };
}

function records<T>(prefix: string): T[] {
  return fs
    .readdirSync(recordDir)
    .filter((n) => n.startsWith(prefix) && n.endsWith(".json"))
    .map((n) => JSON.parse(fs.readFileSync(path.join(recordDir, n), "utf8")) as T);
}

async function waitFor<T>(probe: () => T | null | undefined | false, label: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every console.error line from here on, passed through to the real console. */
function captureErrors(): () => string[] {
  const lines: string[] = [];
  const real = console.error.bind(console);
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
    real(...args);
  });
  return () => lines;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const launcherDir = () => path.join(tmpDir, "launcher");
const runFilesOnDisk = () =>
  fs.existsSync(launcherDir())
    ? fs.readdirSync(launcherDir()).filter((n) => n.startsWith("tandem-run-"))
    : [];

type Opts = Parameters<typeof createRealSupervisor>[0];
function makeSupervisor(extra: Partial<Opts> = {}): Supervisor {
  const sup = createRealSupervisor({
    integrationsBase: tmpDir,
    homeOverride: fs.realpathSync(os.tmpdir()),
    getBoundMcpAddress: () => ({ address: "127.0.0.1", port: 45678 }),
    stdioBridgeScript: bridgeScript,
    runFileAcl: NO_ACL,
    claudeSettingsHome: path.join(tmpDir, "home"),
    storeLockHeld: () => true,
    restartBackoffsMs: [50],
    ...extra,
  });
  supervisors.push(sup);
  return sup;
}

async function writeIntegration(): Promise<void> {
  const file: IntegrationsFile = {
    schemaVersion: 5,
    integrations: [
      {
        kind: "claude-code",
        id: "active",
        label: "Active Claude",
        configPath: POSIX ? "/home/test/.claude.json" : "C:\\Users\\test\\.claude.json",
        transport: "http",
        url: "http://127.0.0.1:3479/mcp",
        apply: "create",
        workingDirectory: spawnDir,
      },
    ],
  };
  await createIntegrationsStore(tmpDir).write(file);
}

const flagsIn = (args: string[]) => args.filter((a) => a === "--mcp-config" || a === "--settings");
const runRecordFor = (pid: number) =>
  records<RunFilesRecord>("runfiles-").find((r) => r.pid === pid);

beforeEach(async () => {
  vi.stubEnv("TANDEM_OWNERSHIP", "1");
  // #2358 PR 3b-1: `prepareRun` reads the user-level Claude settings through
  // `CLAUDE_CONFIG_DIR` before `claudeSettingsHome`, so without this stub a
  // developer's exported value would be read here (a privacy leak into test
  // runs, and nondeterminism).
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oh-spawn-")));
  spawnDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oh-spawn-cwd-")));
  recordDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oh-spawn-rec-")));
  fs.copyFileSync(STUB_SOURCE, path.join(spawnDir, String(process.pid)));
  bridgeScript = path.join(recordDir, "bridge.js");
  fs.writeFileSync(bridgeScript, "// stands in for the bridge dist; never run here\n");
  process.env.NODE_ENV = "test";
  delete process.env.TANDEM_TAURI_SIDECAR;
  process.env.TANDEM_REAPER_PATH = process.execPath;
  const sentinel = path.join(recordDir, `stub-claude${POSIX ? "" : ".exe"}`);
  fs.writeFileSync(sentinel, "", { mode: 0o755 });
  process.env.TANDEM_CLAUDE_CMD = sentinel;
  process.env.TANDEM_STUB_CLAUDE_RECORD_DIR = recordDir;
  await writeIntegration();
});

afterEach(async () => {
  barrier.hook = null;
  for (const sup of supervisors.splice(0)) await sup.stop().catch(() => {});
  // The supervisor's invariant (owner-handle-bind.ts, `startOverlaps`): no
  // spawn became current while an earlier spawn's state was still alive. Read
  // now, asserted last, so one failure does not leave state for the next test.
  const startOverlaps = ownerHandleBindSnapshotForTests().startOverlaps;
  resetOwnerHandleBindForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const dir of [tmpDir, spawnDir, recordDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // A just-exited child can hold its cwd briefly on Windows; the dir is unique.
    }
  }
  expect(startOverlaps).toBe(0);
});

describe("each spawn gets a handle and its run files (R1)", () => {
  it("a fresh spawn's argv names both files; the stub read them from its own argv", async () => {
    const sup = makeSupervisor();
    await sup.startFresh(spawnDir);
    const [spawnRec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn record");
    const args = spawnRec.claudeArgs;
    expect(args.slice(0, CLAUDE_STREAM_JSON_FLAGS.length)).toEqual([...CLAUDE_STREAM_JSON_FLAGS]);
    const tail = args.slice(CLAUDE_STREAM_JSON_FLAGS.length);
    expect(tail[0]).toBe("--mcp-config");
    expect(tail[2]).toBe("--settings");
    // The session flag stays last (R1.7).
    expect(tail[4]).toBe("--session-id");
    expect(tail).toHaveLength(6);

    const run = await waitFor(() => runRecordFor(spawnRec.pid), "the run-files record");
    expect(run.mcpConfigPath).toBe(tail[1]);
    expect(run.settingsPath).toBe(tail[3]);
    expect(path.dirname(tail[1])).toBe(launcherDir());
    expect(run.sessionId).toBe(tail[5]);
    expect(run.mcp?.ok).toBe(true);
    const entry = run.mcp?.value?.mcpServers.tandem;
    expect(entry?.command).toBe(process.execPath);
    expect(entry?.args).toEqual([bridgeScript]);
    expect(entry?.env.TANDEM_OWNER_HANDLE).toMatch(HANDLE_RE);
    // A base URL, no /mcp, on the bound port and a loopback address R2.2 accepts.
    expect(entry?.env.TANDEM_OWNER_HANDLE_URL).toBe("http://127.0.0.1:45678");
    expect(entry?.env.TANDEM_URL).toBe("http://127.0.0.1:45678");
    expect(JSON.stringify(entry)).not.toMatch(/AUTH_TOKEN|Bearer/);
    expect(run.settings?.value).toEqual({ enabledPlugins: { "tandem@tandem-editor": false } });

    // buildClaudeArgs and the spawned argv agree, flag on.
    expect(
      buildClaudeArgs(
        { sessionId: tail[5], resuming: false },
        { mcpConfigPath: tail[1], settingsPath: tail[3] },
      ),
    ).toEqual(args);
    // The handle is the spawn's own: the current spawn binds it with its id.
    expect(judgeBind(entry?.env.TANDEM_OWNER_HANDLE, tail[5])).not.toBeNull();
  });

  it("a resumed spawn (relaunch) gets a new handle and new paths", async () => {
    const sup = makeSupervisor();
    await sup.startFresh(spawnDir);
    const first = await waitFor(() => records<RunFilesRecord>("runfiles-")[0], "spawn 1");
    await sup.relaunch(spawnDir);
    const second = await waitFor(
      () => records<RunFilesRecord>("runfiles-").find((r) => r.pid !== first.pid),
      "spawn 2",
    );
    const spawn2 = records<SpawnRecord>("spawn-").find((r) => r.pid === second.pid);
    expect(spawn2?.claudeArgs).toContain("--resume");
    expect(second.sessionId).toBe(first.sessionId);
    const h1 = first.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE;
    const h2 = second.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE;
    expect(h1).toMatch(HANDLE_RE);
    expect(h2).toMatch(HANDLE_RE);
    expect(h2).not.toBe(h1);
    expect(second.mcpConfigPath).not.toBe(first.mcpConfigPath);
    expect(second.settingsPath).not.toBe(first.settingsPath);
    // The first spawn's handle no longer binds; its files are gone.
    expect(judgeBind(h1, first.sessionId)).toBeNull();
    expect(judgeBind(h2, second.sessionId)).not.toBeNull();
    await waitFor(() => !fs.existsSync(first.settingsPath as string), "spawn 1's files deleted");
    expect(fs.existsSync(first.mcpConfigPath as string)).toBe(false);
  });

  it("a licence-refused start writes nothing and mints nothing", async () => {
    const sup = makeSupervisor({ aiRefusal: () => REFUSAL });
    await sup.start();
    await sleep(100);
    expect(records("spawn-")).toEqual([]);
    expect(fs.existsSync(launcherDir())).toBe(false);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
  });
});

// Smoke S1 on Windows (#2358, 2026-11-26; Bryan's "Ask Claude Code
// (Recommended)"): an account-synced `tandem@synced` is in no settings file,
// so only Claude Code's own plugin list names it.
describe("the installed-plugin lookup before the write (smoke S1, Windows)", () => {
  async function settingsOfFirstSpawn() {
    const [spawnRec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn record");
    const run = await waitFor(() => runRecordFor(spawnRec.pid), "the run-files record");
    return { spawnRec, run };
  }

  it("a tandem@synced key only the lookup reports is disabled; the lookup gets the child's binary, cwd and environment", async () => {
    const asked: { claudeBin: string; env: NodeJS.ProcessEnv; cwd: string }[] = [];
    const errors = captureErrors();
    const sup = makeSupervisor({
      listInstalledPlugins: async (o) => {
        asked.push(o);
        return { ok: true, keys: ["tandem@synced"], dropped: 0 };
      },
    });
    await sup.startFresh(spawnDir);
    const { run } = await settingsOfFirstSpawn();
    expect(run.settings?.value).toEqual({
      enabledPlugins: { "tandem@synced": false, "tandem@tandem-editor": false },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0].claudeBin).toBe(process.env.TANDEM_CLAUDE_CMD);
    expect(asked[0].cwd).toBe(spawnDir);
    expect(asked[0].env).toEqual(childEnv());
    expect(errors().filter((l) => l.includes("installed plugins"))).toEqual([]);
  });

  it("a failed lookup still spawns with the known key, after one line naming the reason", async () => {
    const errors = captureErrors();
    const sup = makeSupervisor({
      listInstalledPlugins: async () => ({ ok: false, reason: "timeout" }),
    });
    await sup.startFresh(spawnDir);
    const { spawnRec, run } = await settingsOfFirstSpawn();
    expect(flagsIn(spawnRec.claudeArgs)).toEqual(["--mcp-config", "--settings"]);
    expect(run.settings?.value).toEqual({ enabledPlugins: { "tandem@tandem-editor": false } });
    expect(errors().filter((l) => l.includes("installed plugins"))).toEqual([
      "[Launcher] Could not list Claude Code's installed plugins (timeout) — disabling only the Tandem plugin keys its settings files name",
    ]);
  });

  it("#2440: creates both run files while the plugin lookup runs, empty until it answers", async () => {
    const gate = deferred();
    const sup = makeSupervisor({
      listInstalledPlugins: async () => {
        await gate.promise;
        return { ok: true, keys: ["tandem@synced"], dropped: 0 };
      },
    });
    const started = sup.startFresh(spawnDir);
    await waitFor(() => runFilesOnDisk().length === 2, "both files created");
    await sleep(100);
    // The MCP file holds the owner handle, so it waits like the other one.
    for (const n of runFilesOnDisk()) {
      expect(fs.statSync(path.join(launcherDir(), n)).size).toBe(0);
    }
    expect(records("runfiles-")).toEqual([]);
    gate.resolve();
    await started;
    const { run } = await settingsOfFirstSpawn();
    expect(run.settings?.value?.enabledPlugins["tandem@synced"]).toBe(false);
    expect(run.mcp?.ok).toBe(true);
  });

  it("#2440: a stop during the lookup leaves no run file and starts nothing", async () => {
    const gate = deferred();
    const sup = makeSupervisor({
      listInstalledPlugins: async () => {
        await gate.promise;
        return { ok: true, keys: [], dropped: 0 };
      },
    });
    const started = sup.startFresh(spawnDir).catch(() => {});
    await waitFor(() => runFilesOnDisk().length === 2, "both files created");
    const stopped = sup.stop();
    gate.resolve();
    await Promise.all([started, stopped]);
    expect(runFilesOnDisk()).toEqual([]);
  });

  it("#2440: both files refused while the lookup runs: nothing left, mcp's step named", async () => {
    const errors = captureErrors();
    const sup = makeSupervisor({
      runFileNameSuffix: () => "nodir/x",
      listInstalledPlugins: () => Promise.reject(new Error("boom")),
    });
    await sup.startFresh(spawnDir);
    expect(runFilesOnDisk()).toEqual([]);
    expect(errors().some((l) => l.includes("Not passing the run files: mcp-"))).toBe(true);
  });

  it("#2440: one refused file leaves nothing of the other, still waiting one", async () => {
    const lines = captureErrors();
    const sup = makeSupervisor({
      runFileNameSuffix: (kind) => (kind === "settings" ? "nodir/x" : "0".repeat(32)),
      listInstalledPlugins: async () => {
        await sleep(150);
        return { ok: true, keys: [], dropped: 0 };
      },
    });
    await sup.start();
    await waitFor(() => runFilesOnDisk().length === 0, "the tracked deletes", 3_000);
    expect(lines().some((l) => l.includes("Not passing the run files: settings-"))).toBe(true);
  });

  it("a lookup that rejects (a broken seam) falls back the same way", async () => {
    const errors = captureErrors();
    const sup = makeSupervisor({
      listInstalledPlugins: () => Promise.reject(new Error("boom")),
    });
    await sup.startFresh(spawnDir);
    const { run } = await settingsOfFirstSpawn();
    expect(run.settings?.value).toEqual({ enabledPlugins: { "tandem@tandem-editor": false } });
    expect(errors().filter((l) => l.includes("installed plugins"))).toHaveLength(1);
  });

  // Review of #2599, item 1: `prepareRun` awaits the lookup under the
  // supervisor lock, so a runner that never calls back (a grandchild holding
  // stdout) blocked every start. The real lookup's own deadline settles it.
  it("a runner that never calls back settles at the lookup's deadline and the spawn proceeds", async () => {
    const errors = captureErrors();
    let destroyed = 0;
    const neverAnswers: PluginListExec = () => ({
      stdout: { destroy: () => destroyed++ },
    });
    const sup = makeSupervisor({
      listInstalledPlugins: (o) =>
        listInstalledTandemPluginKeys({ ...o, deadlineMs: 20, exec: neverAnswers }),
    });
    await sup.startFresh(spawnDir);
    const { spawnRec, run } = await settingsOfFirstSpawn();
    expect(flagsIn(spawnRec.claudeArgs)).toEqual(["--mcp-config", "--settings"]);
    expect(run.settings?.value).toEqual({ enabledPlugins: { "tandem@tandem-editor": false } });
    expect(destroyed).toBe(1);
    expect(errors().filter((l) => l.includes("installed plugins"))).toEqual([
      "[Launcher] Could not list Claude Code's installed plugins (timeout) — disabling only the Tandem plugin keys its settings files name",
    ]);
  });

  // Review of #2599, item 4: a dropped id is counted in the log, never named.
  it("ids the lookup dropped are counted in one line, never named", async () => {
    const errors = captureErrors();
    const sup = makeSupervisor({
      listInstalledPlugins: async () => ({ ok: true, keys: ["tandem@synced"], dropped: 2 }),
    });
    await sup.startFresh(spawnDir);
    const { run } = await settingsOfFirstSpawn();
    expect(run.settings?.value).toEqual({
      enabledPlugins: { "tandem@synced": false, "tandem@tandem-editor": false },
    });
    expect(errors().filter((l) => l.includes("plugin id"))).toEqual([
      `[Launcher] Claude Code listed 2 Tandem plugin id(s) over ${TANDEM_PLUGIN_KEY_MAX_LENGTH} characters — not disabling them`,
    ]);
  });
});

describe("no usable bridge, no flags (R1.5)", () => {
  async function expectNoFlags(sup: Supervisor) {
    await sup.startFresh(spawnDir);
    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual([]);
    expect(rec.startupFailureResults).toBe("1"); // #2339
    expect(runFilesOnDisk()).toEqual([]);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
    return rec;
  }

  it("the bridge script the entry would name does not exist", async () => {
    await expectNoFlags(makeSupervisor({ stdioBridgeScript: path.join(recordDir, "missing.js") }));
  });

  it.each([
    ["0.0.0.0", { address: "0.0.0.0", port: 3479 }],
    ["a LAN address", { address: "192.168.1.9", port: 3479 }],
    ["nothing bound", null],
  ])("the bound address is %s (Ruling D14)", async (_n, bound) => {
    await expectNoFlags(makeSupervisor({ getBoundMcpAddress: () => bound }));
  });

  it("a file is already present at the run file's name", async () => {
    fs.mkdirSync(launcherDir(), { mode: 0o700 });
    const planted = path.join(launcherDir(), `tandem-run-mcp-${"a".repeat(32)}.json`);
    fs.writeFileSync(planted, "{}");
    const sup = makeSupervisor({ runFileNameSuffix: () => "a".repeat(32) });
    await sup.startFresh(spawnDir);
    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual([]);
    // Only the planted file; nothing of the spawn's left behind, and the
    // planted file untouched. Since #2440 the settings file was also created
    // (beside the refused mcp name) and is deleted by an un-awaited tracked
    // delete, so wait for it to go.
    await waitFor(
      () => JSON.stringify(runFilesOnDisk()) === JSON.stringify([path.basename(planted)]),
      "the settings file's delete",
    );
    expect(runFilesOnDisk()).toEqual([path.basename(planted)]);
    expect(fs.readFileSync(planted, "utf8")).toBe("{}");
  });

  /**
   * One kind fails (a suffix naming a missing subdirectory makes its create
   * fail) while the other succeeds; the barrier holds the succeeding call until
   * the failing one has rejected, so the success lands last (#2440).
   */
  async function oneFails(failing: "mcp" | "settings") {
    let failedSettled = false;
    let settledCalls = 0;
    barrier.hook = async (kind, run) => {
      try {
        if (kind === failing) return await run().finally(() => (failedSettled = true));
        await until(() => failedSettled);
        return await run();
      } finally {
        settledCalls++;
      }
    };
    const logs = captureErrors();
    const sup = makeSupervisor({
      runFileNameSuffix: (kind) => (kind === failing ? `nodir/${"c".repeat(32)}` : "b".repeat(32)),
    });
    await sup.startFresh(spawnDir);
    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual([]);
    // Both calls have settled (bounded, for a build that never starts one),
    // then the tracked deletes must leave nothing.
    await until(() => settledCalls >= 2);
    await waitFor(() => runFilesOnDisk().length === 0, "the tracked deletes", 3_000);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
    expect(logs()).toContain(`[Launcher] Not passing the run files: ${failing}-write failed`);
  }

  it("the settings write fails after the MCP config was written: neither is left", async () => {
    await oneFails("settings");
  });

  it("the MCP config write fails after the settings file was written: neither is left", async () => {
    await oneFails("mcp");
  });

  it("both writes fail: the MCP config's step is logged, and no rejection is left unhandled", async () => {
    let settingsSettled = false;
    barrier.hook = async (kind, run) => {
      if (kind === "settings") return run().finally(() => (settingsSettled = true));
      await until(() => settingsSettled);
      return run();
    };
    const logs = captureErrors();
    const sup = makeSupervisor({
      runFileNameSuffix: (kind) => `nodir/${(kind === "mcp" ? "e" : "f").repeat(32)}`,
    });
    await sup.startFresh(spawnDir);
    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual([]);
    expect(runFilesOnDisk()).toEqual([]);
    const lines = logs().filter((l) => l.includes("Not passing the run files"));
    expect(lines).toEqual(["[Launcher] Not passing the run files: mcp-write failed"]);
  });

  it.runIf(POSIX)("a link at launcher/ (POSIX; Windows: run-files-acl-win)", async () => {
    const elsewhere = path.join(tmpDir, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, launcherDir());
    await expectNoFlags(makeSupervisor());
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it.runIf(POSIX)(
    "a link or a dangling link at the name (POSIX; Windows: run-files-acl-win)",
    async () => {
      fs.mkdirSync(launcherDir(), { mode: 0o700 });
      const target = path.join(tmpDir, "target.json");
      fs.symlinkSync(target, path.join(launcherDir(), `tandem-run-mcp-${"d".repeat(32)}.json`));
      const sup = makeSupervisor({ runFileNameSuffix: () => "d".repeat(32) });
      await sup.startFresh(spawnDir);
      const [rec] = await waitFor(() => {
        const r = records<SpawnRecord>("spawn-");
        return r.length > 0 ? r : null;
      }, "the spawn");
      expect(flagsIn(rec.claudeArgs)).toEqual([]);
      // Only the planted link remains, still dangling: nothing was created
      // through it. The settings file (#2440: now also created) is deleted by
      // an un-awaited tracked delete, so wait for it to go.
      const planted = `tandem-run-mcp-${"d".repeat(32)}.json`;
      await waitFor(
        () => JSON.stringify(runFilesOnDisk()) === JSON.stringify([planted]),
        "the settings file's delete",
      );
      expect(runFilesOnDisk()).toEqual([planted]);
      expect(fs.existsSync(target)).toBe(false);
    },
  );
});

describe("the two run files are written at the same time (#2440)", () => {
  it("one spawn makes exactly two writeRunFile calls, both in flight at once", async () => {
    let entered = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    barrier.hook = async (_kind, run) => {
      entered++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await until(() => entered >= 2);
        return await run();
      } finally {
        inFlight--;
      }
    };
    const sup = makeSupervisor();
    await sup.startFresh(spawnDir);
    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual(["--mcp-config", "--settings"]);
    expect(entered).toBe(2);
    expect(maxInFlight).toBe(2);
  });

  // Only `vitest-windows` and a Windows developer's suite run this: off
  // Windows `writeRunFile` makes no per-file check.
  it.runIf(!POSIX)("the two per-file ACL checks are in flight at once (Windows)", async () => {
    let entered = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const acl: RunFileAcl = {
      ...NO_ACL,
      verifyNoBroadAce: async (p) => {
        if (!p.endsWith(".json")) return;
        entered++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await until(() => entered >= 2);
        } finally {
          inFlight--;
        }
      },
    };
    const sup = makeSupervisor({ runFileAcl: acl });
    await sup.startFresh(spawnDir);
    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual(["--mcp-config", "--settings"]);
    expect(entered).toBe(2);
    expect(maxInFlight).toBe(2);
  });
});

describe("the write's re-checks (R1.8, Ruling M)", () => {
  /** Hold the Nth run-file write (1-based); later writes pass. */
  function holdWrite(n: number) {
    const gate = deferred();
    const reached = deferred();
    let count = 0;
    return {
      gate,
      reached,
      hold: async () => {
        count++;
        if (count === n) {
          reached.resolve();
          await gate.promise;
        }
      },
    };
  }

  it("planAndSpawn: a shutdown (stop()) during a locked start(): no child, no file", async () => {
    const h = holdWrite(1);
    const sup = makeSupervisor({ runFileWriteHold: h.hold });
    const logs = captureErrors();
    const started = sup.start();
    await h.reached.promise;
    const stopped = sup.stop();
    h.gate.resolve();
    await started;
    await stopped;
    await sleep(100);
    // Not vacuous: without the re-check the stub is spawned and then killed
    // by the stop before it can record itself, so the log line is the proof.
    expect(logs().filter((l) => l.includes("Spawning Claude via reaper"))).toEqual([]);
    expect(logs().some((l) => l.includes("Not spawning: Tandem is shutting down"))).toBe(true);
    expect(records("spawn-")).toEqual([]);
    expect(runFilesOnDisk()).toEqual([]);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
  });

  it("planAndSpawn: a crash restart whose write is held while a locked start() spawns finds a child, spawns nothing, deletes its files", async () => {
    const h = holdWrite(2);
    const sup = makeSupervisor({ runFileWriteHold: h.hold });
    const logs = captureErrors();
    await sup.startFresh(spawnDir); // write 1
    const first = await waitFor(() => records<SpawnRecord>("spawn-")[0], "spawn 1");
    process.kill(first.pid, "SIGKILL");
    await h.reached.promise; // the crash restart (write 2) is held
    // The held spawn's state exists but its child is not started: not current.
    const snap = ownerHandleBindSnapshotForTests();
    expect(snap.current).toBeNull();
    expect(snap.spawns.filter((s) => !s.started)).toHaveLength(1);
    await sup.start(); // locked start: write 3, spawns
    const second = await waitFor(
      () => records<RunFilesRecord>("runfiles-").find((r) => r.pid !== first.pid),
      "spawn 2",
    );
    h.gate.resolve();
    await sleep(300);
    // The re-check, not spawnOnce's "already running" guard, refused it.
    expect(logs().some((l) => l.includes("Not spawning: a Claude started meanwhile"))).toBe(true);
    expect(logs().filter((l) => l.includes("Spawn failed"))).toEqual([]);
    expect(records("spawn-")).toHaveLength(2);
    // Only the started spawn's files remain (spawn 2 has not bound).
    expect(runFilesOnDisk().sort()).toEqual(
      [
        path.basename(second.mcpConfigPath as string),
        path.basename(second.settingsPath as string),
      ].sort(),
    );
    const after = ownerHandleBindSnapshotForTests();
    expect(after.spawns).toHaveLength(1);
    expect(after.current).toBe(after.spawns[0].serial);
    expect(
      judgeBind(second.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE, second.sessionId),
    ).toEqual({ serial: after.current });
  });

  it("planAndSpawn: the other order — a locked start() held while a crash restart spawns", async () => {
    const h = holdWrite(2);
    const sup = makeSupervisor({ runFileWriteHold: h.hold, restartBackoffsMs: [400] });
    const logs = captureErrors();
    await sup.startFresh(spawnDir); // write 1
    const first = await waitFor(() => records<SpawnRecord>("spawn-")[0], "spawn 1");
    process.kill(first.pid, "SIGKILL");
    await waitFor(() => sup.status().running === false, "the crash");
    const started = sup.start(); // locked start: write 2, held
    await h.reached.promise;
    // The restart fires (write 3) and spawns while the start is held.
    const second = await waitFor(
      () => records<RunFilesRecord>("runfiles-").find((r) => r.pid !== first.pid),
      "the restart's spawn",
      5_000,
    );
    h.gate.resolve();
    await started;
    await sleep(200);
    expect(logs().some((l) => l.includes("Not spawning: a Claude started meanwhile"))).toBe(true);
    expect(logs().filter((l) => l.includes("Spawn failed"))).toEqual([]);
    expect(records("spawn-")).toHaveLength(2);
    const snap = ownerHandleBindSnapshotForTests();
    expect(snap.spawns).toHaveLength(1);
    expect(
      judgeBind(second.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE, second.sessionId),
    ).toEqual({ serial: snap.current });
    expect(runFilesOnDisk()).toHaveLength(2);
  });

  it("planAndSpawn: the breaker tripped by an unlocked restart chain during the write: no child, no file", async () => {
    const h = holdWrite(2);
    const sup = makeSupervisor({ runFileWriteHold: h.hold, restartBackoffsMs: [400, 20] });
    await sup.startFresh(spawnDir);
    const first = await waitFor(() => records<SpawnRecord>("spawn-")[0], "spawn 1");
    process.kill(first.pid, "SIGKILL");
    await waitFor(() => sup.status().running === false, "the crash");
    const started = sup.start(); // write 2, held
    await h.reached.promise;
    // From here every integrations read fails transiently: the restart chain
    // loops on EPERM until the breaker trips, with no child alive.
    const realReadFile = fs.promises.readFile;
    const spy = vi.spyOn(fs.promises, "readFile").mockImplementation(((
      ...args: Parameters<typeof realReadFile>
    ) => {
      if (String(args[0]).endsWith("integrations.json")) {
        return Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" }));
      }
      return realReadFile(...args);
    }) as typeof realReadFile);
    try {
      await waitFor(() => "lastError" in sup.status() && sup.status(), "the breaker", 8_000);
      h.gate.resolve();
      await started;
    } finally {
      spy.mockRestore();
    }
    await sleep(100);
    expect(records("spawn-")).toHaveLength(1);
    expect(runFilesOnDisk()).toEqual([]);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
  });

  it("planAndSpawn: the licence turning to refuse during the write: no child, no file", async () => {
    let refuse = false;
    const h = holdWrite(1);
    const sup = makeSupervisor({
      runFileWriteHold: h.hold,
      aiRefusal: () => (refuse ? REFUSAL : null),
    });
    const started = sup.start();
    await h.reached.promise;
    refuse = true;
    h.gate.resolve();
    await started;
    await sleep(100);
    expect(records("spawn-")).toEqual([]);
    expect(runFilesOnDisk()).toEqual([]);
    expect(sup.status()).toMatchObject({ running: false, lastError: "unlicensed" });
  });

  it("stopAndSpawn: a shutdown during a locked relaunch: no child, no file, why shutting-down", async () => {
    const h = holdWrite(2);
    const sup = makeSupervisor({ runFileWriteHold: h.hold });
    await sup.startFresh(spawnDir);
    await waitFor(() => records("spawn-").length === 1, "spawn 1");
    const relaunched = sup.relaunch(spawnDir);
    await h.reached.promise;
    const stopped = sup.stop();
    h.gate.resolve();
    expect(await relaunched).toEqual({ spawned: false, why: "shutting-down" });
    await stopped;
    await sleep(100);
    expect(records("spawn-")).toHaveLength(1);
    expect(runFilesOnDisk()).toEqual([]);
    expect(sup.status().running).toBe(false);
  });

  it("stopAndSpawn: the licence turning to refuse during a locked relaunch throws LicenseRefusedError, no child, no file; activation brings Claude back", async () => {
    let refuse = false;
    const h = holdWrite(2);
    const sup = makeSupervisor({
      runFileWriteHold: h.hold,
      aiRefusal: () => (refuse ? REFUSAL : null),
    });
    await sup.startFresh(spawnDir);
    await waitFor(() => records("spawn-").length === 1, "spawn 1");
    const relaunched = sup.relaunch(spawnDir);
    await h.reached.promise;
    refuse = true;
    h.gate.resolve();
    await expect(relaunched).rejects.toBeInstanceOf(LicenseRefusedError);
    await sleep(100);
    expect(records("spawn-")).toHaveLength(1);
    expect(runFilesOnDisk()).toEqual([]);
    expect(sup.status()).toMatchObject({ running: false, lastError: "unlicensed" });
    refuse = false;
    await sup.resumeAfterLicence();
    await waitFor(() => records("spawn-").length === 2, "the resumed spawn");
  });
});

describe("teardown on every exit path (R4)", () => {
  it("a spawn that never binds: both files deleted at teardown (stop)", async () => {
    const sup = makeSupervisor();
    await sup.startFresh(spawnDir);
    const run = await waitFor(() => records<RunFilesRecord>("runfiles-")[0], "spawn");
    expect(fs.existsSync(run.mcpConfigPath as string)).toBe(true);
    expect(fs.existsSync(run.settingsPath as string)).toBe(true);
    const handle = run.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE;
    await sup.stop();
    // No waiting: stop() (a normal quit) awaits the deletions (review item 9).
    expect(runFilesOnDisk()).toEqual([]);
    expect(judgeBind(handle, run.sessionId)).toBeNull();
  });

  it("stop() waits for a hung run-file deletion, and at most one second from when its bound is armed (#2421 review)", async () => {
    const sup = makeSupervisor();
    await sup.startFresh(spawnDir);
    await waitFor(() => records<RunFilesRecord>("runfiles-")[0], "spawn");
    const real = await vi.importActual<typeof import("../../../src/server/launcher/run-files.js")>(
      "../../../src/server/launcher/run-files.js",
    );
    const del = vi.mocked(deleteRunFile);
    // Every deletion from here on hangs until the test lets it go (in the
    // `finally`, so `afterEach`'s own stop() is not held a second).
    const hang = deferred();
    del.mockImplementation(() => hang.promise);
    // Only the timeout functions: the child's exit still arrives through real
    // I/O, and `Date.now()` and `setImmediate` below stay real. No spy on the
    // faked `setTimeout`: `afterEach`'s restoreAllMocks would put the fake
    // back after the clock is gone.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const stopping = sup.stop().then(() => {
        settled = true;
      });
      // stopInternal arms one fake timer (its SIGTERM grace) and clears it
      // when the child's exit arrives. That exit runs the teardown (which
      // deletes the run files), and once stopInternal has resolved, stop()
      // arms its bound: the one fake timer left. The count alone is already 1
      // during the grace, so the delete is part of the condition. The fake
      // clock has not moved since it was installed, so the bound is measured
      // from that moment.
      const deadline = Date.now() + 15_000;
      while (!(del.mock.calls.length > 0 && vi.getTimerCount() === 1)) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for stop()'s bound");
        await new Promise((r) => setImmediate(r));
      }
      expect(vi.getTimerCount()).toBe(1);
      expect(del).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(999);
      await new Promise((r) => setImmediate(r));
      expect(settled, "still waiting at 999 ms").toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await new Promise((r) => setImmediate(r));
      expect(settled, "resolved by 1,000 ms").toBe(true);
      await stopping;
    } finally {
      vi.useRealTimers();
      del.mockImplementation(real.deleteRunFile);
      hang.resolve();
    }
  });

  it("stop() resolves as soon as a pending deletion settles, before its bound, with no fake time passing (#2438 review)", async () => {
    // The twin of the bound above: the deletion is still pending when stop()
    // arms its bound, then settles. A build that always waited the full second
    // would never settle here, since the fake clock never moves.
    const sup = makeSupervisor();
    await sup.startFresh(spawnDir);
    await waitFor(() => records<RunFilesRecord>("runfiles-")[0], "spawn");
    const real = await vi.importActual<typeof import("../../../src/server/launcher/run-files.js")>(
      "../../../src/server/launcher/run-files.js",
    );
    const del = vi.mocked(deleteRunFile);
    const held = deferred();
    del.mockImplementation(() => held.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const stopping = sup.stop().then(() => {
        settled = true;
      });
      const deadline = Date.now() + 10_000;
      // The bound is armed: the delete has begun (the exit ran the teardown,
      // and cleared the SIGTERM grace) and the bound is the one fake timer.
      while (!(del.mock.calls.length > 0 && vi.getTimerCount() === 1)) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for stop()'s bound");
        await new Promise((r) => setImmediate(r));
      }
      expect(settled).toBe(false);
      held.resolve();
      while (!settled) {
        if (Date.now() > deadline) throw new Error("stop() did not resolve without fake time");
        await new Promise((r) => setImmediate(r));
      }
      await stopping;
    } finally {
      vi.useRealTimers();
      del.mockImplementation(real.deleteRunFile);
      held.resolve();
    }
  });

  it("an exit before binding (a crash) ends the spawn, and the crash restart's spawn is a new one", async () => {
    const sup = makeSupervisor();
    await sup.startFresh(spawnDir);
    const first = await waitFor(() => records<RunFilesRecord>("runfiles-")[0], "spawn 1");
    process.kill(first.pid, "SIGKILL");
    const second = await waitFor(
      () => records<RunFilesRecord>("runfiles-").find((r) => r.pid !== first.pid),
      "the restart",
    );
    await waitFor(() => !fs.existsSync(first.settingsPath as string), "spawn 1's files deleted");
    expect(
      judgeBind(first.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE, first.sessionId),
    ).toBeNull();
    expect(
      judgeBind(second.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE, second.sessionId),
    ).not.toBeNull();
  });

  it("stopByChoice (Off in settings) tears down", async () => {
    const sup = makeSupervisor();
    await sup.startFresh(spawnDir);
    const run = await waitFor(() => records<RunFilesRecord>("runfiles-")[0], "spawn");
    await sup.updateSettings({ startMode: "off" });
    await waitFor(() => runFilesOnDisk().length === 0, "the files deleted");
    expect(
      judgeBind(run.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE, run.sessionId),
    ).toBeNull();
  });

  // POSIX only, like stream-json-protocol.test.ts's superseded-exit block: the
  // stub's delayed exit is a SIGTERM handler, and on Windows `kill()` ends the
  // process with no handler run. Platform-neutral cover of the property:
  // ownership-owner-handle-bind.test.ts, "a late teardown of an older spawn".
  it.runIf(process.platform !== "win32")(
    "a relaunch's teardown of the previous spawn (its exit lands before the new spawn starts) leaves the new spawn's files and handle working (POSIX)",
    async () => {
      process.env.TANDEM_STUB_CLAUDE_EXIT_DELAY_MS = "300";
      const sup = makeSupervisor();
      await sup.startFresh(spawnDir);
      const first = await waitFor(() => records<RunFilesRecord>("runfiles-")[0], "spawn 1");
      await sup.relaunch(spawnDir);
      const second = await waitFor(
        () => records<RunFilesRecord>("runfiles-").find((r) => r.pid !== first.pid),
        "spawn 2",
      );
      // Spawn 1's exit (and its idempotent teardown) has landed by now.
      await waitFor(() => records("exited-").length >= 1, "spawn 1's exit", 15_000);
      await sleep(100);
      expect(fs.existsSync(second.mcpConfigPath as string)).toBe(true);
      expect(fs.existsSync(second.settingsPath as string)).toBe(true);
      expect(
        judgeBind(second.mcp?.value?.mcpServers.tandem.env.TANDEM_OWNER_HANDLE, second.sessionId),
      ).not.toBeNull();
    },
    // Three waits of up to 15 s each, and the stub's delayed exit has run
    // slow under a full run: the default 15 s would cut the last wait short.
    30_000,
  );
});

/**
 * The run files' read-back before the spawn (smoke S1, Claude Code 2.1.332 on
 * Linux: a truncated `--settings` file is ignored silently, so the plugin's
 * Tandem toolset loads beside the launcher's; Bryan, 2026-11-26, "Guard it
 * before the flip (Recommended)"). The hold damages the first spawn's files
 * after the write and before the spawn; the crash restart's are left alone.
 */
describe("the run files are read back before the spawn (S1)", () => {
  const GUARD_LINE = (kind: string, reason: string) =>
    `[Launcher] Not spawning: the run ${kind} does not read back as written (${reason})`;

  type Damage = "delete" | "truncate" | "swap" | "none";
  /** Damage the first spawn's file of `kind` (`"mcp"` or `"settings"`). */
  function damageOnce(kind: "mcp" | "settings", how: Damage) {
    let calls = 0;
    return async () => {
      calls += 1;
      if (calls > 1 || how === "none") return;
      const name = runFilesOnDisk().find((n) => n.startsWith(`tandem-run-${kind}-`));
      if (!name) throw new Error(`no ${kind} run file to damage`);
      const file = path.join(launcherDir(), name);
      const text = fs.readFileSync(file, "utf8");
      if (how === "delete") fs.unlinkSync(file);
      else if (how === "truncate") fs.writeFileSync(file, text.slice(0, text.length >> 1));
      // Same length, other bytes: the last newline becomes a space.
      else fs.writeFileSync(file, `${text.slice(0, -1)} `);
    };
  }

  /**
   * Boot (`start()`, the `startInternal` path): the first spawn is refused with
   * exactly one launcher line and no child, its files are deleted and its handle
   * ended, `spawn-failed` with a restart pending; the restart then spawns a
   * child whose run files read whole.
   */
  async function refusedThenRestarted(
    kind: "mcp" | "settings",
    how: Exclude<Damage, "none">,
    label: string,
    reason: string,
  ) {
    const logs = captureErrors();
    const sup = makeSupervisor({
      runFileWriteHold: damageOnce(kind, how),
      restartBackoffsMs: [400],
    });
    await sup.start();
    expect(records("spawn-")).toEqual([]);
    // Its handle ended with the refusal (`discard` is synchronous).
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
    expect(sup.status()).toMatchObject({
      running: false,
      lastError: "spawn-failed",
      restartPending: true,
    });
    const launcherLines = logs().filter(
      (l) => l.includes("Not spawning") || l.includes("Spawn failed"),
    );
    expect(launcherLines).toEqual([GUARD_LINE(label, reason)]);
    // Never the file's contents or its path: no handle, no run-file name, no
    // part of the app-data directory.
    const all = logs().join("\n");
    expect(all).not.toMatch(/th_[A-Za-z0-9_-]{32}|tandem-run-/);
    expect(all).not.toContain(tmpDir);
    await waitFor(() => runFilesOnDisk().length === 0, "the refused spawn's files deleted");

    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the restart's spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual(["--mcp-config", "--settings"]);
    const run = await waitFor(() => runRecordFor(rec.pid), "the restart's run files");
    expect(run.mcp?.ok).toBe(true);
    expect(run.settings?.ok).toBe(true);
  }

  it("a missing settings file refuses the spawn (missing), then the restart spawns", async () => {
    await refusedThenRestarted("settings", "delete", "settings file", "missing");
  });

  it("a truncated settings file refuses the spawn (size), then the restart spawns", async () => {
    await refusedThenRestarted("settings", "truncate", "settings file", "size");
  });

  it("a truncated MCP config refuses the spawn (size), then the restart spawns", async () => {
    await refusedThenRestarted("mcp", "truncate", "MCP config", "size");
  });

  it("a same-length settings file with other bytes refuses the spawn (content)", async () => {
    await refusedThenRestarted("settings", "swap", "settings file", "content");
  });

  it.each(RUN_FILE_READ_BACK_REASONS)(
    "the refusal line for reason %s names the kind and the reason, and nothing else",
    (reason) => {
      const err = new RunFileGuardError("settings file", reason);
      expect(`[Launcher] Not spawning: ${err.message}`).toBe(GUARD_LINE("settings file", reason));
      expect(err.message).not.toMatch(/[/\\]/);
    },
  );

  it("a valid pair spawns at once, with both flags, and no guard line", async () => {
    const logs = captureErrors();
    const sup = makeSupervisor({ runFileWriteHold: damageOnce("settings", "none") });
    await sup.start();
    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual(["--mcp-config", "--settings"]);
    const run = await waitFor(() => runRecordFor(rec.pid), "the run files");
    expect(run.settings?.ok).toBe(true);
    expect(logs().filter((l) => l.includes("Not spawning"))).toEqual([]);
  });

  // Review of #2599, item 3: a user start used to throw (the route's 500) AND
  // schedule the crash restart, so Claude started a moment after the failure
  // was reported. Now the throw is the whole answer: no restart, no breaker
  // attempt, and a status that says stopped with `spawn-failed`, as the route
  // does.
  it.each([
    ["Start fresh", (sup: Supervisor) => sup.startFresh(spawnDir)],
    ["Relaunch", (sup: Supervisor) => sup.relaunch(spawnDir)],
    ["Start", (sup: Supervisor) => sup.startByUser()],
  ])("a user %s throws the guard's error and schedules no restart", async (_label, act) => {
    const logs = captureErrors();
    const sup = makeSupervisor({
      runFileWriteHold: damageOnce("settings", "truncate"),
      restartBackoffsMs: [50],
    });
    await expect(act(sup)).rejects.toBeInstanceOf(RunFileGuardError);
    expect(records("spawn-")).toEqual([]);
    expect(logs().filter((l) => l.includes("Not spawning"))).toEqual([
      GUARD_LINE("settings file", "size"),
    ]);
    const status = sup.status();
    expect(status).toEqual(expect.objectContaining({ running: false, lastError: "spawn-failed" }));
    expect(status).not.toHaveProperty("restartPending");
    // Well past the 50 ms backoff a scheduled restart would have used.
    await sleep(400);
    expect(records("spawn-")).toEqual([]);
    expect(sup.status()).toEqual(
      expect.objectContaining({ running: false, lastError: "spawn-failed" }),
    );
    // The user's next try is not held back by the refused one: it spawns.
    await sup.startByUser();
    await waitFor(() => records<SpawnRecord>("spawn-")[0], "the next user start's spawn");
  });
});

describe("the remaining R4.4 exit paths", () => {
  it("reaperPath() throwing (no reaper anywhere): no run file, no spawn state", async () => {
    process.env.TANDEM_REAPER_PATH = path.join(recordDir, "no-such-reaper");
    // Nor under the working directory: `reaperPath` falls back to
    // `<cwd>/reaper/target/release/`, which a developer's build fills.
    vi.spyOn(process, "cwd").mockReturnValue(recordDir);
    // Nor at the other fallbacks (beside node, Tauri's binaries/), which an
    // npm-install layout can fill — the `hideReaper()` shape from
    // supervisor-turn-delivery.test.ts; afterEach's restoreAllMocks undoes it.
    const realExistsSync = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) =>
      path.basename(String(p)).startsWith("tandem-reaper") ? false : realExistsSync(p),
    );
    const sup = makeSupervisor();
    // The reaper's own refusal, so an unrelated throw does not pass.
    await expect(sup.startFresh(spawnDir)).rejects.toThrow(REAPER_NOT_FOUND_MARKER);
    await sleep(100);
    expect(runFilesOnDisk()).toEqual([]);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
  });

  it.runIf(POSIX)(
    "an early 'error' before 'spawn' (an unrunnable reaper, EACCES): no run file, no spawn state (POSIX)",
    async () => {
      const unrunnable = path.join(recordDir, "reaper-not-executable");
      fs.writeFileSync(unrunnable, "", { mode: 0o644 });
      process.env.TANDEM_REAPER_PATH = unrunnable;
      // EACCES is `spawn-failed`, which schedules a restart. At the helper's
      // 50 ms backoff that restart registers its own spawn state while this
      // test is still polling (ownership-flag-on on #2574: `serial` one past
      // the failed spawn, `started: false`). This test judges the failed
      // spawn's own teardown, so no restart may run inside it.
      const sup = makeSupervisor({ restartBackoffsMs: [60_000] });
      await expect(sup.startFresh(spawnDir)).rejects.toThrow();
      // The child's async 'error' discards the run files; poll for that end
      // state rather than a fixed sleep, which a loaded CI runner outran
      // (ownership-flag-on on #2486: the run file still on disk after 200 ms).
      await vi.waitFor(() => expect(runFilesOnDisk()).toEqual([]), { timeout: 5_000 });
      expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
    },
  );
});

describe("the boot sweep (R1.9)", () => {
  function plantOld(name: string) {
    fs.mkdirSync(launcherDir(), { recursive: true, mode: 0o700 });
    const file = path.join(launcherDir(), name);
    fs.writeFileSync(file, "{}");
    const old = (Date.now() - RUN_FILE_SWEEP_AGE_MS - 60_000) / 1000;
    fs.utimesSync(file, old, old);
    return file;
  }

  it("start() sweeps an old run file before the first spawn while holding the store lock", async () => {
    const old = plantOld(`tandem-run-mcp-${"9".repeat(32)}.json`);
    const sup = makeSupervisor({ aiRefusal: () => REFUSAL });
    await sup.start();
    expect(fs.existsSync(old)).toBe(false);
  });

  it("does nothing without the store lock", async () => {
    const old = plantOld(`tandem-run-mcp-${"8".repeat(32)}.json`);
    const sup = makeSupervisor({ aiRefusal: () => REFUSAL, storeLockHeld: () => false });
    await sup.start();
    expect(fs.existsSync(old)).toBe(true);
  });
});

describe("#1123 A2: a start the local period holds writes no run files and mints no handle", () => {
  /** A local-period seam whose `held` the test flips. */
  function localPeriod(initially: boolean) {
    let held = initially;
    return {
      seam: { held: () => held, subscribe: () => () => {} },
      set: (v: boolean) => {
        held = v;
      },
    };
  }

  it("a boot held by the local period: no run file, no registered spawn, no child", async () => {
    const lp = localPeriod(true);
    let writes = 0;
    const sup = makeSupervisor({
      localPeriod: lp.seam,
      runFileWriteHold: async () => {
        writes += 1;
      },
    });
    const logs = captureErrors();
    await sup.start();
    await sleep(100);
    // Held BEFORE the write, not discarded after it: no handle was minted.
    expect(writes).toBe(0);
    expect(logs().some((l) => l.includes("not starting Claude (boot)"))).toBe(true);
    expect(records("spawn-")).toEqual([]);
    expect(runFilesOnDisk()).toEqual([]);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
  });

  it("the local period begins while the run files are written: the start is held, its files are deleted and its handle ended", async () => {
    const lp = localPeriod(false);
    const gate = deferred();
    const reached = deferred();
    const sup = makeSupervisor({
      localPeriod: lp.seam,
      runFileWriteHold: async () => {
        reached.resolve();
        await gate.promise;
      },
    });
    const logs = captureErrors();
    const started = sup.start();
    await reached.promise;
    // The files and the spawn's state exist now (the write is done, the
    // re-checks are not): the positive control for what follows.
    expect(runFilesOnDisk()).toHaveLength(2);
    expect(ownerHandleBindSnapshotForTests().spawns).toHaveLength(1);
    lp.set(true);
    gate.resolve();
    await started;
    await waitFor(() => runFilesOnDisk().length === 0, "the run files deleted");
    expect(logs().some((l) => l.includes("not starting Claude (boot)"))).toBe(true);
    expect(logs().filter((l) => l.includes("Spawning Claude via reaper"))).toEqual([]);
    expect(records("spawn-")).toEqual([]);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
  });
});

describe("#1123 A2: a message start the local period holds during the run-file write", () => {
  it("the switch lands while a message start's run files are written: nothing spawns, its files are deleted and its handle ended", async () => {
    let held = false;
    let standbyCb: ((event: TandemEvent) => void) | null = null;
    const gate = deferred();
    const reached = deferred();
    const sup = makeSupervisor({
      localPeriod: { held: () => held, subscribe: () => () => {} },
      subscribeDuringStandby: (cb) => {
        standbyCb = cb;
        return () => {
          standbyCb = null;
        };
      },
      runFileWriteHold: async () => {
        reached.resolve();
        await gate.promise;
      },
    });
    await sup.updateSettings({ startMode: "on-click" });
    await sup.start(); // on-click: no boot start, the standby watch is armed
    expect(standbyCb).not.toBeNull();
    const logs = captureErrors();
    (standbyCb as unknown as (event: TandemEvent) => void)({
      id: "evt_msg",
      type: "chat:message",
      timestamp: Date.now(),
      payload: { messageId: "m1", text: "hi" },
    } as TandemEvent);
    await reached.promise;
    // The positive control: the message start wrote its files and registered.
    expect(runFilesOnDisk()).toHaveLength(2);
    expect(ownerHandleBindSnapshotForTests().spawns).toHaveLength(1);
    held = true; // the switch to the local model lands during the write
    gate.resolve();
    await waitFor(() => runFilesOnDisk().length === 0, "the run files deleted");
    await waitFor(
      () => !(sup.status() as { restartPending?: true }).restartPending,
      "the message start to finish",
    );
    expect(logs().some((l) => l.includes("not starting Claude (message)"))).toBe(true);
    expect(logs().filter((l) => l.includes("Spawning Claude via reaper"))).toEqual([]);
    expect(records("spawn-")).toEqual([]);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
    expect(sup.status()).toMatchObject({ running: false, heldForLocalModel: true });
  });
});

describe("flag off: master's spawn exactly (Ruling I, the dark requirement)", () => {
  it("no new argument, no launcher/ directory, no handle, no sweep", async () => {
    vi.stubEnv("TANDEM_OWNERSHIP", "");
    // A matching run file two hours old: a flag-on boot would sweep it.
    fs.mkdirSync(launcherDir(), { mode: 0o700 });
    const old = path.join(launcherDir(), `tandem-run-mcp-${"7".repeat(32)}.json`);
    fs.writeFileSync(old, "{}");
    const twoHoursAgo = (Date.now() - 2 * RUN_FILE_SWEEP_AGE_MS) / 1000;
    fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
    const sup = makeSupervisor();
    await sup.start();
    const [rec] = await waitFor(() => {
      const r = records<SpawnRecord>("spawn-");
      return r.length > 0 ? r : null;
    }, "the spawn");
    expect(flagsIn(rec.claudeArgs)).toEqual([]);
    const tail = rec.claudeArgs.slice(CLAUDE_STREAM_JSON_FLAGS.length);
    expect(buildClaudeArgs({ sessionId: tail[1], resuming: tail[0] === "--resume" })).toEqual(
      rec.claudeArgs,
    );
    // Nothing swept, nothing written.
    expect(fs.readdirSync(launcherDir())).toEqual([path.basename(old)]);
    expect(records("runfiles-")).toEqual([]);
    expect(ownerHandleBindSnapshotForTests().spawns).toEqual([]);
  });

  it("the spawned environment strips the handle and its URL variable, flag on or off", () => {
    const base = {
      PATH: "/bin",
      TANDEM_OWNER_HANDLE: `th_${"x".repeat(32)}`,
      TANDEM_OWNER_HANDLE_URL: "http://127.0.0.1:1",
    };
    for (const flag of ["", "1"]) {
      vi.stubEnv("TANDEM_OWNERSHIP", flag);
      expect(childEnv(base, [])).toEqual({
        PATH: "/bin",
      });
    }
  });
});

describe("the greeting, flag on (#2358 PR 3b-2c: by bound transport, ownership design §7.3)", () => {
  it("a spawn with run files classifies by the reply's transport fact, never by its session id", async () => {
    type Query = {
      sessionId: string | undefined;
      replyTo: string | undefined;
      inProgress: boolean | undefined;
      bound?: boolean;
    };
    let classifier: ((q: Query) => boolean) | null = null;
    const sup = makeSupervisor({
      greeting: { isOwed: () => true, markDone: async () => {} },
      subscribeTandemReply: () => () => {},
      registerGreetingReplyClassifier: (fn) => {
        classifier = fn;
        return () => {
          classifier = null;
        };
      },
      userChatSnapshot: () => ({ ids: new Set<string>(), unread: false }),
    });
    await sup.startFresh(spawnDir);
    const run = await waitFor(() => records<RunFilesRecord>("runfiles-")[0], "the spawn");
    expect(run.mcpConfigPath).toBeDefined();
    await waitFor(() => records("turn-").length > 0, "the greeting turn");
    const classify = (sessionId: string | undefined, bound?: boolean) =>
      (classifier as ((q: Query) => boolean) | null)?.({
        sessionId,
        replyTo: undefined,
        inProgress: undefined,
        ...(bound !== undefined ? { bound } : {}),
      }) ?? false;
    // Master's rule would tag both of these (Ruling A's regression test,
    // until 3b-2c): the child's own id, and no id at all.
    expect(classify(run.sessionId)).toBe(false);
    expect(classify(undefined)).toBe(false);
    expect(classify(run.sessionId, false)).toBe(false);
    expect(classify("00000000-0000-4000-8000-000000000000", true)).toBe(true);
  });
});
