/**
 * End-to-end coverage for the launcher's `stream-json` wire protocol (#1267).
 *
 * The auto-launcher is default-on, so its spawn arguments and its stdin
 * bootstrap turn are exercised by every user on every launch — yet #1267
 * shipped both with no coverage, because the protocol is only observable from
 * the process on the *other* end of the pipe. These tests supply that process:
 * `stub-claude-cli.cjs` stands in for the `claude` binary, records the argument
 * vector it was handed, and validates the user turn the supervisor writes.
 *
 * There is deliberately no `spawn` mocking anywhere here — a mock would assert
 * that the supervisor calls a function we wrote, not that a real child process
 * receives a well-formed protocol.
 *
 * See the header of `stub-claude-cli.cjs` for how the stub gets exec'd
 * cross-platform (the "pid-name trick").
 */

import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TandemEvent } from "../../../src/server/events/types.js";
import type { IntegrationsFile } from "../../../src/server/integrations/schema.js";
import { createIntegrationsStore } from "../../../src/server/integrations/storage.js";
import { buildClaudeArgs } from "../../../src/server/launcher/spawn-args.js";
import { createSupervisor as createRealSupervisor } from "../../../src/server/launcher/supervisor.js";
import type { Supervisor } from "../../../src/server/launcher/supervisor-types.js";
import {
  CLAUDE_STREAM_JSON_FLAGS,
  TANDEM_MCP_ALLOW_RULES,
} from "../../../src/shared/launcher/claude-flags.js";
import {
  SUPERVISOR_GREETING_PROMPT,
  SUPERVISOR_INITIAL_PROMPT,
  SUPERVISOR_NO_ARM_CLAUSE,
  SUPERVISOR_NO_UNASKED_WORK_CLAUSE,
  SUPERVISOR_WAKE_PROMPT,
} from "../../../src/shared/launcher/contract.js";

/**
 * Every fixture here spawns in an `os.tmpdir()` folder, and the spawn cwd is
 * home-confined (#1822 item 4a). The temp root is inside home on Windows and
 * outside it (`/tmp`) on ubuntu, so without this seam the whole file would mean
 * one thing locally and another on `check`. A caller's own `homeOverride` wins.
 */
function createSupervisor(opts: Parameters<typeof createRealSupervisor>[0]): Supervisor {
  return createRealSupervisor({ homeOverride: fs.realpathSync(os.tmpdir()), ...opts });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB_SOURCE = path.join(HERE, "stub-claude-cli.cjs");
/** Sentinel for `TANDEM_CLAUDE_CMD`, so the recorded argv proves the binary the
 * supervisor chose actually reached the reaper's argument vector. A real,
 * executable file at an ABSOLUTE path, minted per test: the launcher resolves
 * its command before spawning and spawns nothing for a name that resolves to
 * no startable file (#2199). Never run — the reaper here is node, which runs
 * the pid-named stub instead. */
const CLAUDE_BIN_NAME = `tandem-stub-claude-sentinel${process.platform === "win32" ? ".exe" : ""}`;
let CLAUDE_BIN_SENTINEL: string;
const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";

const ENV_KEYS = [
  "TANDEM_REAPER_PATH",
  "TANDEM_TAURI_SIDECAR",
  "NODE_ENV",
  "TANDEM_CLAUDE_CMD",
  "TANDEM_STUB_CLAUDE_RECORD_DIR",
  "TANDEM_STUB_CLAUDE_TURN_DELAY_MS",
  "TANDEM_STUB_CLAUDE_CLOSE_STDIN_AFTER_FIRST_TURN",
  "TANDEM_STUB_CLAUDE_EXIT_DELAY_MS",
  "TANDEM_STUB_CLAUDE_PERMISSION_DENIALS",
  "TANDEM_STUB_CLAUDE_NO_CONVERSATION",
] as const;

let tmpDir: string;
let spawnDir: string;
let recordDir: string;
/** Extra spawn dirs minted mid-test (the relocation cases need a second
 * folder). Cleaned by the same retry-tolerant sweep as the fixed three. */
let extraDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

interface SpawnRecord {
  pid: number;
  reaperFirstArg: string;
  claudeBin: string;
  claudeArgs: string[];
  cwd: string;
}

interface TurnRecord {
  pid: number;
  seq: number;
  at: number;
  raw: string;
  problems: string[];
  text: string | null;
}

/** Every turn the stub has received, in arrival order.
 *
 * Ordered by wall-clock first and `seq` only as a tie-break: `seq` restarts at
 * 0 in each spawned stub, so across a restart two records share seq 0 and a
 * seq-only sort silently interleaves the two processes' turns. */
function turnRecords(): TurnRecord[] {
  return recordsWithPrefix<TurnRecord>("turn-").sort((a, b) => a.at - b.at || a.seq - b.seq);
}

/** Turns received by one specific stub process. Use this rather than an index
 * into `turnRecords()` whenever a restart is involved — it is immune to
 * cross-process ordering entirely. */
function turnsFromPid(pid: number): TurnRecord[] {
  return turnRecords().filter((t) => t.pid === pid);
}

/**
 * A supervisor whose event subscription is captured rather than wired to the
 * real queue, so a test can push an event without standing up Y.Doc observers.
 *
 * The queue's own gates (Solo hold, privacy hold) are deliberately NOT modelled
 * here — they run before any subscriber is called, and pinning them against a
 * fake would only assert that the fake behaves like the fake. What the real
 * default subscription does in Solo is covered where the real queue lives, in
 * `event-queue.test.ts`. These tests own the other half: given an event that
 * has already cleared those gates, what does the supervisor do with it?
 */
function supervisorWithEventSink(extra?: Partial<Parameters<typeof createSupervisor>[0]>): {
  sup: Supervisor;
  emit: (event: TandemEvent) => void;
  subscriberCount: () => number;
} {
  const callbacks = new Set<(event: TandemEvent) => void>();
  const sup = createSupervisor({
    // Spread first so a caller cannot silently replace the event sink or the
    // integrations base the whole fixture rests on.
    ...extra,
    integrationsBase: tmpDir,
    subscribeToEvents: (cb) => {
      callbacks.add(cb);
      return () => callbacks.delete(cb);
    },
  });
  return {
    sup,
    emit: (event) => {
      for (const cb of [...callbacks]) cb(event);
    },
    subscriberCount: () => callbacks.size,
  };
}

let eventSeq = 0;
function annotationEvent(): TandemEvent {
  return {
    id: `evt_${eventSeq++}`,
    type: "annotation:created",
    timestamp: Date.now(),
    documentId: "d1",
    payload: { annotationId: `ann_${eventSeq}`, content: "look at this", textSnippet: "x" },
  } as TandemEvent;
}

function documentEvent(): TandemEvent {
  return {
    id: `evt_${eventSeq++}`,
    type: "document:switched",
    timestamp: Date.now(),
    documentId: "d1",
    payload: { fileName: "other.md" },
  } as TandemEvent;
}

function chatEvent(): TandemEvent {
  return {
    id: `evt_${eventSeq++}`,
    type: "chat:message",
    timestamp: Date.now(),
    documentId: "d1",
    // The real `ChatMessagePayload` (`src/shared/events/types.ts`). An earlier
    // draft left this as `{ messageId, content, author }` -- fields that do not
    // exist on it, with the required `text`/`replyTo`/`anchor` absent -- and
    // widened the cast to `as unknown as TandemEvent` to keep it compiling.
    // That converts a mismatch tsc had just CAUGHT back into a silent one,
    // which is the opposite of what bringing `tests/` into a typechecked
    // program is for. It is inert while the supervisor reads only `event.type`
    // (the wake turn deliberately carries no payload; see supervisor.ts), but
    // #438's payload-aware dispatch would consume a shape no producer emits.
    // No guessing was involved: the three required fields have obvious values
    // for a top-level chat message.
    payload: {
      messageId: `msg_${eventSeq}`,
      text: "are you there?",
      replyTo: null,
      anchor: null,
    },
  } as TandemEvent;
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stream-json-")));
  spawnDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stream-json-cwd-")));
  recordDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stream-json-rec-")));

  // The pid-name trick: the reaper's first argument is `String(process.pid)`,
  // and node treats its first argument as the script path. Copying the stub to
  // that exact name inside the spawn cwd makes node run it.
  fs.copyFileSync(STUB_SOURCE, path.join(spawnDir, String(process.pid)));
  extraDirs = [];

  // reaperPath()'s dev override only applies when NODE_ENV !== "production"
  // AND TANDEM_TAURI_SIDECAR !== "1".
  process.env.NODE_ENV = "test";
  delete process.env.TANDEM_TAURI_SIDECAR;
  process.env.TANDEM_REAPER_PATH = process.execPath;
  CLAUDE_BIN_SENTINEL = path.join(recordDir, CLAUDE_BIN_NAME);
  fs.writeFileSync(CLAUDE_BIN_SENTINEL, "", { mode: 0o755 });
  process.env.TANDEM_CLAUDE_CMD = CLAUDE_BIN_SENTINEL;
  process.env.TANDEM_STUB_CLAUDE_RECORD_DIR = recordDir;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const dir of [tmpDir, spawnDir, recordDir, ...extraDirs]) {
    // Retries, and a swallow of last resort. These are OS temp dirs, and on
    // Windows a just-exited child can still hold its cwd and its running
    // script file briefly — `spawnDir` is both. Letting that surface would red
    // a test whose assertions all passed, blaming the product for a cleanup
    // race; the dirs are `mkdtemp`-unique, so a leaked one is inert.
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch (err) {
      console.error(`[test] could not remove temp dir ${dir}:`, (err as Error).message);
    }
  }
});

/**
 * `workingDirectory` defaults to `spawnDir` and must normally be SET, not just
 * passed as a startFresh() override: a supervisor-initiated restart rebuilds
 * the plan with no override and falls back to os.homedir(), where the stub does
 * not exist.
 *
 * Pass `null` to omit the key entirely. That fixture exists for the one
 * assertion that cannot be made with it present — that a bare relaunch leaves
 * the key ABSENT. With `workingDirectory: spawnDir` configured, a bare relaunch
 * resolves to exactly `spawnDir`, so `persistWorkingDirectory`'s
 * unchanged-value early return makes the write a no-op whether or not the
 * intent guard exists, and the test cannot fail.
 */
async function writeClaudeIntegration(workingDirectory: string | null = spawnDir): Promise<void> {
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
        ...(workingDirectory === null ? {} : { workingDirectory }),
      },
    ],
  };
  await createIntegrationsStore(tmpDir).write(file);
}

/** The claude-code entry as currently persisted. */
async function readClaudeEntry(): Promise<Record<string, unknown> | undefined> {
  const file = await createIntegrationsStore(tmpDir).read();
  return file.integrations.find((i) => i.kind === "claude-code") as
    | Record<string, unknown>
    | undefined;
}

function recordsWithPrefix<T>(prefix: string): T[] {
  return fs
    .readdirSync(recordDir)
    .filter((n) => n.startsWith(prefix) && n.endsWith(".json"))
    .map((n) => JSON.parse(fs.readFileSync(path.join(recordDir, n), "utf8")) as T);
}

/** Poll until `probe` returns a truthy value, or fail with `label`. */
async function waitFor<T>(
  probe: () => T | null | undefined,
  label: string,
  ms = 10_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("launcher stream-json protocol — fresh spawn (#1267)", () => {
  it("hands the CLI the stream-json flag vector and a fresh --session-id", async () => {
    await writeClaudeIntegration();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      await sup.startFresh(spawnDir);
      const [spawnRec] = await waitFor(() => {
        const recs = recordsWithPrefix<SpawnRecord>("spawn-");
        return recs.length > 0 ? recs : null;
      }, "the stub CLI to record its argv");

      // The reaper contract: argv[0] is the supervisor's pid, argv[1] is the
      // Claude binary, the rest is buildClaudeArgs().
      expect(spawnRec.reaperFirstArg).toBe(String(process.pid));
      expect(spawnRec.claudeBin).toBe(CLAUDE_BIN_SENTINEL);
      expect(spawnRec.cwd).toBe(spawnDir);

      expect(spawnRec.claudeArgs.slice(0, CLAUDE_STREAM_JSON_FLAGS.length)).toEqual([
        ...CLAUDE_STREAM_JSON_FLAGS,
      ]);
      const tail = spawnRec.claudeArgs.slice(CLAUDE_STREAM_JSON_FLAGS.length);
      expect(tail[0]).toBe("--session-id");
      expect(tail).toHaveLength(2);
      expect(tail[1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      expect(spawnRec.claudeArgs).not.toContain("--resume");
      // The whole vector must be exactly what the exported builder produces.
      expect(spawnRec.claudeArgs).toEqual(buildClaudeArgs({ sessionId: tail[1], resuming: false }));
    } finally {
      await sup.stop();
    }
  });

  // This is also the deadlock regression test. The stub emits `init` only after
  // a turn arrives (as the real CLI does), so a supervisor that waits for `init`
  // before writing never writes at all and this test times out. Verified by
  // positive control on 2026-08-04: reintroducing the wait reds exactly this
  // test.
  it("writes a well-formed user turn on spawn, without waiting for the CLI's init line", async () => {
    await writeClaudeIntegration();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      await sup.startFresh(spawnDir);
      const [turn] = await waitFor(() => {
        const recs = recordsWithPrefix<TurnRecord>("turn-");
        return recs.length > 0 ? recs : null;
      }, "the stub CLI to receive a user turn");

      // The stub is the judge of well-formedness — it lists every way the
      // envelope deviates from the stream-json user-turn shape.
      expect(turn.problems).toEqual([]);
      expect(turn.text).toBe(SUPERVISOR_INITIAL_PROMPT);
      // Exactly one JSON object, newline-framed — no pretty-printing.
      expect(turn.raw).not.toContain("\n");
      expect(JSON.parse(turn.raw)).toEqual({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: SUPERVISOR_INITIAL_PROMPT }] },
        isSynthetic: true,
      });
    } finally {
      await sup.stop();
    }
  });

  // DELIBERATELY ABSENT: an integration-level test that the stdout framer
  // reassembles a split `init` line.
  //
  // One existed and asserted "a turn was received", on the reasoning that a
  // supervisor parsing raw chunks would never recognise `subtype: "init"` and
  // so would never send the turn. That reasoning died with the init deadlock
  // fix: the bootstrap turn is now written on spawn, before any stdout is read,
  // so the turn proves nothing about parsing. Confirmed by negative control —
  // suppressing the stub's `init` line ENTIRELY left the test green, i.e. it
  // would also have passed with the framer deleted.
  //
  // It is removed rather than reworded because after the fix the supervisor
  // does not act on any stdout line: what remains is the (still unconfirmed)
  // `result.errors` branch and pass-through logging. There is currently no
  // observable behaviour for a framing bug to break at this level.
  //
  // Framing and UTF-8 decoding ARE covered, as direct unit tests over
  // `createLineFramer` in supervisor.test.ts — including a negative control
  // showing `chunk.toString()` yields U+FFFD on a split multi-byte character.
  // Integration-level coverage becomes meaningful again in Group K, when
  // `result` messages start driving idle tracking; add it back there, with the
  // assertion keyed on idleness rather than on the turn.
});

describe("launcher stream-json protocol — resumed spawn (#1267)", () => {
  it("passes --resume and sends NO bootstrap turn", async () => {
    await writeClaudeIntegration();
    fs.writeFileSync(
      path.join(tmpDir, "launcher-session.json"),
      JSON.stringify({ sessionId: VALID_UUID }),
      "utf8",
    );
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      // start() (not startFresh) so the saved session survives into the plan.
      await sup.start();
      const [spawnRec] = await waitFor(() => {
        const recs = recordsWithPrefix<SpawnRecord>("spawn-");
        return recs.length > 0 ? recs : null;
      }, "the stub CLI to record its argv");

      expect(spawnRec.claudeArgs.slice(-2)).toEqual(["--resume", VALID_UUID]);
      expect(spawnRec.claudeArgs).not.toContain("--session-id");
      // #2286: the resume arm carries the explicit permission posture too —
      // whether a resumed `-p` session keeps its creation-time mode is not
      // established, so it must not depend on it.
      expect(spawnRec.claudeArgs).toEqual(
        buildClaudeArgs({ sessionId: VALID_UUID, resuming: true }),
      );
      const mode = spawnRec.claudeArgs.indexOf("--permission-mode");
      expect(spawnRec.claudeArgs[mode + 1]).toBe("auto");
      const allow = spawnRec.claudeArgs.indexOf("--allowedTools");
      expect(spawnRec.claudeArgs[allow + 1]?.split(",")).toEqual([...TANDEM_MCP_ALLOW_RULES]);

      // A resumed conversation already contains the bootstrap prompt; sending
      // it again would inject a duplicate turn. The stub records a turn the
      // instant one arrives, so a stable absence over a window that comfortably
      // exceeds the observed init→turn latency is the check available to us.
      await new Promise((resolve) => setTimeout(resolve, 750));
      expect(recordsWithPrefix<TurnRecord>("turn-")).toHaveLength(0);
    } finally {
      await sup.stop();
    }
  });
});

describe("launcher stream-json protocol — permission denials (#2286)", () => {
  it("logs a result envelope's permission_denials by tool name, never by input", async () => {
    await writeClaudeIntegration();
    process.env.TANDEM_STUB_CLAUDE_PERMISSION_DENIALS = JSON.stringify([
      {
        tool_name: "mcp__tandem__tandem_status",
        tool_use_id: "toolu_1",
        tool_input: { documentId: "PLANTED-TOOL-INPUT" },
      },
    ]);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      await sup.startFresh(spawnDir);
      const line = await waitFor(
        () =>
          errSpy.mock.calls
            .map((c) => c.map(String).join(" "))
            .find((l) => l.includes("for want of permission")),
        "the supervisor to log the denial",
      );
      expect(line).toContain("mcp__tandem__tandem_status");
      expect(line).not.toContain("PLANTED-TOOL-INPUT");
      const all = errSpy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
      expect(all).not.toContain("PLANTED-TOOL-INPUT");
    } finally {
      await sup.stop();
      errSpy.mockRestore();
    }
  });
});

// Group K: the supervisor, not the channel shim, turns Tandem activity into a
// Claude turn. The spike (docs/spikes/channel-push-stream-json.md) measured a
// channel notification arriving at the shim and producing no turn at all, with
// an aliveness control ruling out a dead process — so this path is load-bearing
// for every event-driven interaction the product has, not an optimisation.
describe("supervisor-owned turn delivery (#1266)", () => {
  /** Wait until `n` turns have been recorded, then hold still long enough that
   * an (n+1)th would have shown up. Both halves matter: the first proves the
   * wake fired, the second is what distinguishes "coalesced into one" from
   * "the second one is merely late". */
  async function expectExactlyTurns(n: number, label: string): Promise<TurnRecord[]> {
    const turns = await waitFor(() => {
      const recs = turnRecords();
      return recs.length >= n ? recs : null;
    }, label);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(turnRecords()).toHaveLength(n);
    return turns;
  }

  it("wakes an idle session when Tandem activity arrives", async () => {
    await writeClaudeIntegration();
    const { sup, emit } = supervisorWithEventSink();
    try {
      await sup.startFresh(spawnDir);
      await waitFor(() => (turnRecords().length > 0 ? true : null), "the bootstrap turn");

      emit(annotationEvent());

      const turns = await expectExactlyTurns(2, "the wake turn");
      expect(turns[0].text).toBe(SUPERVISOR_INITIAL_PROMPT);
      expect(turns[1].text).toBe(SUPERVISOR_WAKE_PROMPT);
      // The wake must be as well-formed as the bootstrap turn — it goes through
      // the same envelope, and a malformed one would be silently ignored.
      expect(turns[1].problems).toEqual([]);
    } finally {
      await sup.stop();
    }
  }, 25_000);

  // `chat:message` is the one wake-worthy type that isn't an `annotation:*`
  // prefix match, so it is the one a dropped clause in `isWakeWorthy` would
  // silently lose. It is also the only type the queue delivers in Solo, which
  // makes it the sole wake path a Solo user has.
  // A wake owed when the child died must survive into the next spawn. The
  // resumed path sends no bootstrap turn, so without the carry-over the
  // notification is discarded and the user's comment goes unannounced until
  // some later, unrelated event happens to wake the session.
  it("carries an undelivered wake across a crash restart", async () => {
    // Hold the bootstrap turn open so the event lands while it is in flight and
    // becomes a pending wake rather than being delivered immediately.
    process.env.TANDEM_STUB_CLAUDE_TURN_DELAY_MS = "600000";
    await writeClaudeIntegration();
    const { sup, emit } = supervisorWithEventSink();
    try {
      // Must start FRESH. A resumed spawn killed inside RESUME_CONFIRM_MS has
      // its saved session cleared as presumed-bad, so the restart would come
      // back fresh and its bootstrap turn would mask the carry-over. A fresh
      // spawn is "confirmed" from the start, so its session survives the crash
      // and the restart genuinely takes the no-bootstrap-turn resume path.
      await sup.startFresh(spawnDir);
      const first = sup.status();
      if (!first.running) throw new Error("expected a running supervisor");
      await waitFor(() => (turnRecords().length >= 1 ? true : null), "the bootstrap turn");

      // Deferred behind the bootstrap turn, which the stub will never answer.
      emit(annotationEvent());

      process.kill(first.reaperPid, "SIGKILL");

      // Keyed on the RESPAWNED process, not on an index into all turns: the
      // stub's per-process seq restarts at 0, so "turn 1 overall" is ambiguous
      // across a restart. The respawn resumes, so it sends no bootstrap turn of
      // its own — any turn it does send is the carried-over wake.
      const second = await waitFor(() => {
        const s = sup.status();
        return s.running && s.reaperPid !== first.reaperPid ? s : null;
      }, "an automatic restart with a new reaper");
      const carried = await waitFor(
        () => {
          const recs = turnsFromPid(second.reaperPid);
          return recs.length > 0 ? recs : null;
        },
        "the carried-over wake on the respawned session",
        15_000,
      );
      expect(carried[0].text).toBe(SUPERVISOR_WAKE_PROMPT);
    } finally {
      await sup.stop();
    }
  }, 30_000);

  it("wakes on chat as well as annotations", async () => {
    await writeClaudeIntegration();
    const { sup, emit } = supervisorWithEventSink();
    try {
      await sup.startFresh(spawnDir);
      await waitFor(() => (turnRecords().length > 0 ? true : null), "the bootstrap turn");

      emit(chatEvent());

      const turns = await expectExactlyTurns(2, "the wake turn from chat");
      expect(turns[1].text).toBe(SUPERVISOR_WAKE_PROMPT);
    } finally {
      await sup.stop();
    }
  }, 25_000);

  it("coalesces a burst arriving mid-turn into exactly one wake", async () => {
    // Hold each turn open long enough that the whole burst lands inside the
    // bootstrap turn's in-flight window.
    process.env.TANDEM_STUB_CLAUDE_TURN_DELAY_MS = "700";
    await writeClaudeIntegration();
    const { sup, emit } = supervisorWithEventSink();
    try {
      await sup.startFresh(spawnDir);
      for (let i = 0; i < 5; i++) emit(annotationEvent());

      const turns = await expectExactlyTurns(2, "one coalesced wake turn");
      expect(turns[1].text).toBe(SUPERVISOR_WAKE_PROMPT);
    } finally {
      await sup.stop();
    }
  });

  it("does not wake on document lifecycle events", async () => {
    await writeClaudeIntegration();
    const { sup, emit } = supervisorWithEventSink();
    try {
      await sup.startFresh(spawnDir);
      await waitFor(() => (turnRecords().length > 0 ? true : null), "the bootstrap turn");

      for (let i = 0; i < 3; i++) emit(documentEvent());
      // Only the bootstrap turn. Tab switching must not conscript the session.
      await expectExactlyTurns(1, "no additional turn");

      // Positive control from the SAME sample. Without it this test would also
      // pass with the whole subscription severed — "no wake" would then be true
      // for the wrong reason. Proving the emit path is still live is what makes
      // the silence above attributable to the filter.
      emit(annotationEvent());
      const turns = await expectExactlyTurns(2, "the control wake");
      expect(turns[1].text).toBe(SUPERVISOR_WAKE_PROMPT);
    } finally {
      await sup.stop();
    }
  }, 25_000);

  // The latch is the safeguard against wakes wedging permanently when a
  // `result` envelope goes missing. Left untested, the safeguard against
  // silent failure would itself be unverified — so the window is injectable.
  it("breaks the in-flight latch when no result arrives", async () => {
    // Stub never answers within the test's lifetime, so `turnInFlight` would
    // stay set forever without the latch.
    process.env.TANDEM_STUB_CLAUDE_TURN_DELAY_MS = "600000";
    await writeClaudeIntegration();
    const { sup, emit } = supervisorWithEventSink({ wakeLatchMs: 300 });
    try {
      await sup.startFresh(spawnDir);
      await waitFor(() => (turnRecords().length > 0 ? true : null), "the bootstrap turn");

      // Arrives while the (never-answered) bootstrap turn is in flight.
      emit(annotationEvent());

      const turns = await expectExactlyTurns(2, "the wake released by the latch");
      expect(turns[1].text).toBe(SUPERVISOR_WAKE_PROMPT);
    } finally {
      await sup.stop();
    }
  }, 25_000);

  // The docblock on `teardownTurnDelivery` warns specifically about a
  // superseded spawn's subscription outliving it. A crash-restart is the path
  // that produces one, so the count must return to 1 — not climb to 2.
  it("does not accumulate subscriptions across a crash restart", async () => {
    await writeClaudeIntegration();
    const { sup, subscriberCount } = supervisorWithEventSink();
    try {
      await sup.startFresh(spawnDir);
      const first = sup.status();
      if (!first.running) throw new Error("expected a running supervisor");
      expect(subscriberCount()).toBe(1);

      // Kill the reaper out from under the supervisor — an unrequested exit,
      // so the restart path (not the stop path) runs.
      process.kill(first.reaperPid, "SIGKILL");

      await waitFor(() => {
        const s = sup.status();
        return s.running && s.reaperPid !== first.reaperPid ? s : null;
      }, "an automatic restart with a new reaper");
      expect(subscriberCount()).toBe(1);
    } finally {
      await sup.stop();
    }
  }, 25_000);

  // The reason this whole group exists. #1267 justified sending no bootstrap
  // turn on resume by arguing the channel would push work to the session — and
  // the spike showed it does not, which left a resumed session permanently
  // inert. It now wakes on activity instead.
  it("wakes a RESUMED session, which gets no bootstrap turn", async () => {
    await writeClaudeIntegration();
    fs.writeFileSync(
      path.join(tmpDir, "launcher-session.json"),
      JSON.stringify({ sessionId: VALID_UUID }),
      "utf8",
    );
    const { sup, emit } = supervisorWithEventSink();
    try {
      await sup.start();
      await waitFor(() => {
        const recs = recordsWithPrefix<SpawnRecord>("spawn-");
        return recs.length > 0 ? recs : null;
      }, "the stub CLI to record its argv");
      expect(turnRecords()).toHaveLength(0);

      emit(annotationEvent());

      const turns = await expectExactlyTurns(1, "the wake turn on a resumed session");
      expect(turns[0].text).toBe(SUPERVISOR_WAKE_PROMPT);
    } finally {
      await sup.stop();
    }
  });

  // A subscription outliving its child would write wake turns into a dead pipe
  // forever, and would keep `getSubscriberCount()` claiming something is
  // attached after everything has stopped.
  it("detaches its event subscription when the child stops", async () => {
    await writeClaudeIntegration();
    const { sup, subscriberCount } = supervisorWithEventSink();
    await sup.startFresh(spawnDir);
    expect(subscriberCount()).toBe(1);

    await sup.stop();
    await waitFor(() => (subscriberCount() === 0 ? true : null), "the subscription to detach");
  });

  // `stopInternal` has an escalation path that gives up on a reaper surviving
  // SIGKILL: it logs "abandoning handle", drops `child`, and returns — with the
  // process still alive, so its `exit` never fires. Releasing the subscription
  // only from the `exit` handler would therefore leak it for the life of the
  // server, and hand the NEXT start a second live subscription. Simulated by
  // neutering `kill()` on the handle, which is what an unkillable reaper looks
  // like from here.
  it("releases the subscription even when the child never exits", async () => {
    await writeClaudeIntegration();
    const { sup, subscriberCount } = supervisorWithEventSink();
    await sup.startFresh(spawnDir);
    const running = sup.status();
    if (!running.running) throw new Error("expected a running supervisor");
    expect(subscriberCount()).toBe(1);

    // `stopInternal` signals via `ChildProcess#kill`, not `process.kill`, so
    // the prototype is where an unkillable reaper has to be simulated. Neutered
    // rather than mocked out: the supervisor must still walk its real SIGTERM →
    // SIGKILL → give-up escalation, which is the branch under test.
    //
    // Patching a global prototype is only safe because vitest's default `forks`
    // pool gives each test FILE its own process (no pool override in
    // vitest.config.ts) — the patch cannot reach a concurrently running file.
    // Restored in `finally` regardless.
    const realKill = ChildProcess.prototype.kill;
    ChildProcess.prototype.kill = () => true;
    try {
      await sup.stop();
      // The handle was abandoned with the process still alive, so no `exit`
      // fired and no exit-handler teardown ran. This must still be 0.
      expect(subscriberCount()).toBe(0);
      expect(sup.status().running).toBe(false);
    } finally {
      ChildProcess.prototype.kill = realKill;
      // Reap the deliberately-orphaned reaper and WAIT for it to actually go.
      // Its cwd is `spawnDir`, and Windows refuses to remove a directory that
      // is a live process's working directory — so returning before it dies
      // makes `afterEach`'s cleanup throw EPERM and reds a test that passed.
      try {
        process.kill(running.reaperPid, "SIGKILL");
      } catch {
        // already gone
      }
      await waitFor(
        () => {
          try {
            // Signal 0 probes liveness without delivering anything.
            process.kill(running.reaperPid, 0);
            return null;
          } catch {
            return true;
          }
        },
        "the orphaned reaper to die",
        10_000,
      );
    }
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("stdin EPIPE end-to-end (#1757) — POSIX only", () => {
  it("a failed wake write ends the child and the ladder brings a resumed one back, server intact", async () => {
    // POSIX-only by measurement: on Windows a write racing the child's exit
    // produces EOF (libuv UV_EOF) only in a race no test can drive
    // deterministically, while an alive child that closed fd 0 accepts a small
    // write with no error at all. The Windows path is pinned by the unit layer
    // in supervisor.test.ts instead.
    process.env.TANDEM_STUB_CLAUDE_CLOSE_STDIN_AFTER_FIRST_TURN = "1";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await writeClaudeIntegration();
    // wakeLatchMs: 500 BOUNDS the failure mode — without it a coalesced write
    // defers to the 10-minute latch-breaker and this case hangs. It is not the
    // measured common path (the stub answers at turnDelayMs = 50 ms, long
    // before the +250 ms liveness tick this case waits for), so justify it as
    // the bound, or a later /simplify removes the option.
    const { sup, emit } = supervisorWithEventSink({ wakeLatchMs: 500, restartBackoffsMs: [0] });
    try {
      await sup.startFresh(spawnDir);
      const first = sup.status();
      if (!first.running) throw new Error("expected a running supervisor");
      const pid1 = first.reaperPid;

      // Pre-emit gate: the bootstrap turn recorded AND the stub's stdin close
      // observed AND the first liveness record present. The liveness record is
      // written SYNCHRONOUSLY at the close, before the interval — a stub that
      // died at the close cannot produce it, with no timing dependency.
      await waitFor(() => {
        const hasInitial = turnsFromPid(pid1).some((t) => t.text === SUPERVISOR_INITIAL_PROMPT);
        let closed = false;
        let alive = false;
        for (const n of fs.readdirSync(recordDir)) {
          if (n === `closed-stdin-${pid1}.json`) closed = true;
          if (n === `alive-${pid1}.json`) alive = true;
        }
        return hasInitial && closed && alive ? true : null;
      }, "the bootstrap turn and the stub's stdin close");

      interface AliveRecord {
        devNullFd: number;
        at: number;
      }
      const readAlive = (): AliveRecord =>
        JSON.parse(fs.readFileSync(path.join(recordDir, `alive-${pid1}.json`), "utf8"));
      const firstAlive = readAlive();
      // Second record — the +250 ms interval tick — with a strictly greater
      // `at` proves the stub SURVIVED its stdin close (a stub that process.
      // exit()s right after writing both records never produces it). Compared
      // on the record's own `at` field, never on mtime: ext4 stamps at jiffy
      // granularity (4 ms on Ubuntu's HZ=250 kernel), so EQUAL mtimes are the
      // expected outcome there and an mtime assertion reds a correct build.
      const secondAlive = await waitFor(() => {
        const rec = readAlive();
        return rec.at > firstAlive.at ? rec : null;
      }, "a second liveness record proving the stub survived its stdin close");
      // Proof fd 0 was free at reopen, i.e. closeSync(0) succeeded. Strictly
      // it does not by itself prove no other descriptor still references the
      // pipe's read end; that holds here because Node does not dup fd 0.
      expect(secondAlive.devNullFd).toBe(0);

      emit(annotationEvent());

      // Proximate detector FIRST: the supervisor's own log line, captured by
      // spying console.error for the duration of the case.
      await waitFor(
        () =>
          errSpy.mock.calls.flat().join("\n").includes("[Launcher] Claude stdin write failed (")
            ? true
            : null,
        "the stdin-gone log line",
      );

      const second = await waitFor(() => {
        const s = sup.status();
        return s.running && s.reaperPid !== pid1 ? s : null;
      }, "an automatic restart with a new reaper");
      const pid2 = second.reaperPid;
      // Give a crash loop time to reveal a third spawn before pinning the
      // stable count. Without this settle, the assertion can win the race.
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Exactly two spawns: no crash loop, no missing restart.
      expect(recordsWithPrefix("spawn-")).toHaveLength(2);
      // The restart after the kill is a RESUMING spawn — narrowed off the
      // discriminated union, never read as sup.status().resuming (TS2339).
      expect(second.resuming).toBe(true);
      // Documentation, not one of the discriminating assertions: vacuous once
      // running is asserted, since the running branch carries no lastError.
      // Read off the un-narrowed union — declared on both branches, so it
      // typechecks where `resuming` does not.
      expect(sup.status().lastError).toBeUndefined();

      // Case 2, same run: the owed wake crosses the kill, and it is the ONLY
      // turn the resumed child gets. Deleting the wake carry (or the teardown
      // promotion behind it) yields zero turns; a respawn that came back fresh
      // instead yields the initial prompt. Both directions discriminate.
      const pid2turns = await waitFor(() => {
        const recs = turnsFromPid(pid2);
        return recs.length > 0 ? recs : null;
      }, "the owed wake on the resumed child");
      expect(pid2turns).toHaveLength(1);
      expect(pid2turns[0].problems).toEqual([]);
      expect(pid2turns[0].text).toBe(SUPERVISOR_WAKE_PROMPT);
      expect(pid2turns[0].text).not.toBe(SUPERVISOR_INITIAL_PROMPT);
    } finally {
      errSpy.mockRestore();
      try {
        fs.unlinkSync(path.join(spawnDir, String(process.pid)));
      } catch {
        // already removed
      }
      await sup.stop();
    }
  }, 30_000);
});

describe.skipIf(process.platform === "win32")(
  "a superseded spawn's exit does not act on its successor (#1995) — POSIX only",
  () => {
    // POSIX-only for the same reason as the #1757 suite above: the supersede is
    // driven by the stdin-gone kill, which only produces an EPIPE
    // deterministically here. It is the one path that leaves a `killed` handle
    // so `stopInternal` returns without awaiting the exit — which is what makes
    // a LATE exit constructible at all.
    const SESSION_FILE = "launcher-session.json";
    const sessionPath = () => path.join(tmpDir, SESSION_FILE);

    async function writeSavedSession(): Promise<void> {
      await writeClaudeIntegration();
      fs.writeFileSync(sessionPath(), JSON.stringify({ sessionId: VALID_UUID }), "utf8");
    }

    /** The stub records one file per stdin close and one per delayed exit. */
    const hasRecord = (name: string) => fs.existsSync(path.join(recordDir, name));

    /**
     * The saved session id, or null if the file is gone.
     *
     * Read by CONTENT, never by `existsSync`: a cleared session is immediately
     * followed by a restart that mints a fresh id and writes the file straight
     * back, so a presence check passes on the very defect these specs exist to
     * catch. Surviving the clear means the file still names THIS session.
     */
    function savedSessionId(): string | null {
      try {
        return JSON.parse(fs.readFileSync(sessionPath(), "utf8")).sessionId ?? null;
      } catch {
        return null;
      }
    }

    it("a superseded late exit clears neither the successor's session nor its timer", async () => {
      // 3000 ms must exceed the time from spawn A to `relaunch()` — that is
      // when `stopInternal` cancels A's own timer, and A's `resumeConfirmed`
      // has to still be false at its exit or neither half discriminates.
      const resumeConfirmMs = 3000;
      process.env.TANDEM_STUB_CLAUDE_CLOSE_STDIN_AFTER_FIRST_TURN = "1";
      // Holds A's exit until `relaunch()` has made B the current spawn.
      process.env.TANDEM_STUB_CLAUDE_EXIT_DELAY_MS = "800";
      // Each resumed spawn says its conversation is missing, so an unconfirmed
      // non-zero exit clears at once (#2358 S2) — without it, a first exit is
      // kept anyway and neither half below discriminates.
      process.env.TANDEM_STUB_CLAUDE_NO_CONVERSATION = "1";
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      await writeSavedSession();
      const { sup, emit } = supervisorWithEventSink({
        wakeLatchMs: 500,
        restartBackoffsMs: [0],
        resumeConfirmMs,
      });
      try {
        await sup.start();
        const first = sup.status();
        if (!first.running) throw new Error("expected a running supervisor");
        const pid1 = first.reaperPid;
        expect(first.resuming).toBe(true);

        // A resuming spawn gets no bootstrap turn, so the wake IS the first
        // turn — and it is what makes the stub close its own stdin.
        emit(annotationEvent());
        await waitFor(
          () =>
            turnsFromPid(pid1).length > 0 && hasRecord(`closed-stdin-${pid1}.json`) ? true : null,
          "the wake turn and the stub's stdin close on spawn A",
        );
        // Let the in-flight turn's result land so the next wake is a fresh
        // write rather than a coalesced one.
        await new Promise((resolve) => setTimeout(resolve, 300));
        emit(annotationEvent());
        await waitFor(
          () =>
            errSpy.mock.calls.flat().join("\n").includes("[Launcher] Claude stdin write failed (")
              ? true
              : null,
          "the stdin-gone kill on spawn A",
        );

        // A is now killed-but-alive, so `stopInternal` drops the handle without
        // awaiting its exit and B becomes current while A is still running.
        await sup.relaunch();
        const second = sup.status();
        if (!second.running) throw new Error("expected spawn B to be running");
        const pid2 = second.reaperPid;
        expect(pid2).not.toBe(pid1);
        expect(second.resuming).toBe(true);
        const bSpawnedAt = Date.now();

        await waitFor(
          () => (hasRecord(`exited-${pid1}.json`) ? true : null),
          "spawn A's late, non-zero exit",
        );
        // Kills the unguarded `clearSavedSession`: A's verdict (resuming, the
        // message, code 3, unconfirmed) is about A, but the file it unlinks is the one B is
        // running on.
        expect(savedSessionId()).toBe(VALID_UUID);

        // Kills the unguarded `clearTimeout`: with it, A's late exit took B's
        // handle out of the shared slot, so B's `resumeConfirmed` never flips
        // and B's own non-zero exit below deletes the session.
        await waitFor(
          () =>
            turnsFromPid(pid2).length > 0 && hasRecord(`closed-stdin-${pid2}.json`) ? true : null,
          "the owed wake and the stdin close on spawn B",
        );
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, bSpawnedAt + resumeConfirmMs + 400 - Date.now())),
        );
        emit(annotationEvent());
        await waitFor(
          () => (hasRecord(`exited-${pid2}.json`) ? true : null),
          "spawn B's own non-zero exit",
        );
        expect(savedSessionId()).toBe(VALID_UUID);
      } finally {
        errSpy.mockRestore();
        await sup.stop();
      }
    }, 30_000);

    it("the current spawn's own exit still clears its unconfirmed session", async () => {
      // The over-fix guard: moving the two statements into `if (wasCurrent)`
      // must not stop them running for the spawn that IS current.
      const resumeConfirmMs = 4000;
      process.env.TANDEM_STUB_CLAUDE_CLOSE_STDIN_AFTER_FIRST_TURN = "1";
      process.env.TANDEM_STUB_CLAUDE_EXIT_DELAY_MS = "0";
      // The #1169 shape: a resumed spawn that says its conversation is missing.
      process.env.TANDEM_STUB_CLAUDE_NO_CONVERSATION = "1";
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      await writeSavedSession();
      const { sup, emit } = supervisorWithEventSink({
        wakeLatchMs: 500,
        restartBackoffsMs: [0],
        resumeConfirmMs,
      });
      try {
        await sup.start();
        const first = sup.status();
        if (!first.running) throw new Error("expected a running supervisor");
        const pid1 = first.reaperPid;

        emit(annotationEvent());
        await waitFor(
          () =>
            turnsFromPid(pid1).length > 0 && hasRecord(`closed-stdin-${pid1}.json`) ? true : null,
          "the wake turn and the stub's stdin close",
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        emit(annotationEvent());
        await waitFor(() => (hasRecord(`exited-${pid1}.json`) ? true : null), "the spawn's exit");

        await waitFor(
          () => (savedSessionId() === VALID_UUID ? null : true),
          "the unconfirmed resume's session to be cleared",
          5_000,
        );
        // And the cancelled timer stays cancelled: waiting past the window
        // must not throw out of the callback.
        await new Promise((resolve) => setTimeout(resolve, resumeConfirmMs + 200));
      } finally {
        errSpy.mockRestore();
        await sup.stop();
      }
    }, 30_000);
  },
);

describe("supervisor lastError lifecycle (#1267)", () => {
  it("clears a previous fatal error once a spawn succeeds, and stays clear after stop", async () => {
    await writeClaudeIntegration();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      // 1. Unrunnable reaper (a directory: passes existsSync, cannot exec) →
      //    ENOENT on Windows / EACCES on POSIX. Either sets lastError.
      process.env.TANDEM_REAPER_PATH = os.tmpdir();
      await expect(sup.startFresh(spawnDir)).rejects.toThrow();
      const failed = sup.status();
      expect(failed.running).toBe(false);
      expect(failed.lastError).toBeTruthy();

      // 2. A working spawn must retire it. Before #1267's fix there were four
      //    assignment sites and zero clears.
      process.env.TANDEM_REAPER_PATH = process.execPath;
      await sup.startFresh(spawnDir);
      const running = sup.status();
      expect(running.running).toBe(true);
      expect(running.lastError).toBeUndefined();

      // 3. …and it must not resurface on the next clean stop.
      await sup.stop();
      expect(sup.status()).toEqual({ running: false });
    } finally {
      await sup.stop();
    }
  });
});

describe("supervisor restart lifecycle after relaunch/startFresh (#1267)", () => {
  it("startFresh() lowers stopRequested so an unexpected exit still auto-restarts", async () => {
    await writeClaudeIntegration();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      // startFresh() routes through stopInternal(), which raises stopRequested.
      // If it is never lowered, the exit handler below reads the crash as a
      // deliberate stop and the supervisor stays dead forever.
      await sup.startFresh(spawnDir);
      const first = await waitFor(() => {
        const recs = recordsWithPrefix<SpawnRecord>("spawn-");
        return recs.length > 0 ? recs[0] : null;
      }, "the first stub spawn");

      process.kill(first.pid);

      const recs = await waitFor(
        () => {
          const all = recordsWithPrefix<SpawnRecord>("spawn-");
          return all.length >= 2 ? all : null;
        },
        "the supervisor to auto-restart after an unexpected exit",
        12_000,
      );
      expect(recs.map((r) => r.pid)).not.toContain(undefined);
      expect(new Set(recs.map((r) => r.pid)).size).toBeGreaterThanOrEqual(2);
    } finally {
      await sup.stop();
    }
  }, 20_000);

  it("startFresh() twice in a row does not throw 'Supervisor already running'", async () => {
    // stopInternal()'s early-return-on-already-killed used to leave `child`
    // set, which #1267's new `if (child) throw` in spawnOnce() turned into a
    // user-visible relaunch failure.
    await writeClaudeIntegration();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      await sup.startFresh(spawnDir);
      await expect(sup.startFresh(spawnDir)).resolves.toEqual({ spawned: true });
      await expect(sup.relaunch(spawnDir)).resolves.toEqual({ spawned: true });
      expect(sup.status().running).toBe(true);
    } finally {
      await sup.stop();
    }
  }, 20_000);
});

/**
 * Relocating Claude to another folder.
 *
 * Two independent defects made "restart Claude here" a no-op that also cost the
 * user their conversation, and both are only observable from the far end of the
 * pipe — hence this harness rather than a mock:
 *
 *   1. Claude Code stores conversations per working directory, so the resumed
 *      spawn ran `--resume <id>` in a folder where that id does not exist. It
 *      exited 1, which `shouldClearSession` read as a failed resume (dropping
 *      the conversation) and `scheduleRestart` read as a crash.
 *   2. That restart rebuilt the plan with NO cwd override, so Claude reappeared
 *      in the folder the user had just moved it out of.
 *
 * Asserting the argv proves (1); asserting the persisted integration proves (2).
 */
describe("launcher — relocating Claude to a different folder", () => {
  /** A second spawn dir carrying the stub under the pid-name trick. */
  function makeSpawnDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stream-json-cwd2-")));
    fs.copyFileSync(STUB_SOURCE, path.join(dir, String(process.pid)));
    extraDirs.push(dir);
    return dir;
  }

  /** The either/or session flag and its value — `buildClaudeArgs` guarantees
   * exactly one of `--resume` / `--session-id` is present. */
  function sessionArg(args: string[]): { flag: string; id: string } {
    const i = args.findIndex((a) => a === "--resume" || a === "--session-id");
    expect(i).toBeGreaterThanOrEqual(0);
    return { flag: args[i], id: args[i + 1] };
  }

  /** Spawn records once at least `n` exist. Sorted by pid purely for
   * determinism — pids are neither monotonic nor recycle-free, so callers must
   * identify records by pid (`find(r => r.pid !== first.pid)`), never by index,
   * whenever more than one spawn is involved. */
  async function spawnsInOrder(n: number): Promise<SpawnRecord[]> {
    return waitFor(() => {
      const recs = recordsWithPrefix<SpawnRecord>("spawn-");
      return recs.length >= n ? recs.sort((a, b) => a.pid - b.pid) : null;
    }, `${n} spawn record(s)`);
  }

  it("starts a fresh session rather than a doomed --resume", async () => {
    await writeClaudeIntegration();
    const otherDir = makeSpawnDir();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      await sup.startFresh(spawnDir);
      const [first] = await spawnsInOrder(1);
      const firstArg = sessionArg(first.claudeArgs);
      expect(firstArg.flag).toBe("--session-id");

      await sup.relaunch(otherDir);
      const recs = await spawnsInOrder(2);
      const second = recs.find((r) => r.pid !== first.pid);
      if (!second) throw new Error("no second spawn record");

      // The spawn actually moved...
      expect(second.cwd).toBe(otherDir);
      // ...and did NOT try to resume a conversation that cannot exist there.
      expect(second.claudeArgs).not.toContain("--resume");
      const secondArg = sessionArg(second.claudeArgs);
      expect(secondArg.flag).toBe("--session-id");
      expect(secondArg.id).not.toBe(firstArg.id);
    } finally {
      await sup.stop();
    }
  }, 30_000);

  it("still resumes when the folder has not changed", async () => {
    // The gate must be a cwd comparison, not "any relaunch starts fresh" —
    // otherwise the ordinary recovery restart silently discards the
    // conversation it exists to preserve.
    await writeClaudeIntegration();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      await sup.startFresh(spawnDir);
      const [first] = await spawnsInOrder(1);
      const firstArg = sessionArg(first.claudeArgs);

      await sup.relaunch(spawnDir);
      const recs = await spawnsInOrder(2);
      const second = recs.find((r) => r.pid !== first.pid);
      if (!second) throw new Error("no second spawn record");

      expect(second.cwd).toBe(spawnDir);
      const secondArg = sessionArg(second.claudeArgs);
      expect(secondArg.flag).toBe("--resume");
      expect(secondArg.id).toBe(firstArg.id);
    } finally {
      await sup.stop();
    }
  }, 30_000);

  it("startFresh() in the SAME folder still starts a new conversation", async () => {
    // The one statement `startFresh` does not share with `relaunch` —
    // `clearSavedSession()` — and it is only load-bearing in the case the
    // previous test proves resumes. It must also run BEFORE `buildPlan`, or
    // the plan reads the session it was asked to drop and resumes it. Nothing
    // else pins that ordering, and a silent reorder is invisible in every
    // cross-folder test because the cwd gate starts fresh there anyway.
    await writeClaudeIntegration();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      await sup.startFresh(spawnDir);
      const [first] = await spawnsInOrder(1);
      const firstArg = sessionArg(first.claudeArgs);

      await sup.startFresh(spawnDir);
      const recs = await spawnsInOrder(2);
      const second = recs.find((r) => r.pid !== first.pid);
      if (!second) throw new Error("no second spawn record");

      const secondArg = sessionArg(second.claudeArgs);
      expect(secondArg.flag).toBe("--session-id");
      expect(secondArg.id).not.toBe(firstArg.id);
    } finally {
      await sup.stop();
    }
  }, 30_000);

  it("records the RESOLVED cwd in the session file", async () => {
    // `writeSavedSession(plan.sessionId, plan.cwd)` must store the resolved
    // path, not the caller's raw string. Every other test passes an already
    // realpath'd dir, so a regression to storing the raw input would be
    // invisible there — and very visible in production, where /tmp resolves to
    // /private/tmp on macOS and casing/8.3 names differ on Windows, mismatching
    // the plan's own realpath on the next boot and starting fresh every launch.
    await writeClaudeIntegration();
    const otherDir = makeSpawnDir();
    const sup = createSupervisor({ integrationsBase: tmpDir });
    try {
      await sup.relaunch(otherDir, { persistCwd: true });
      const recs = await spawnsInOrder(1);
      const saved = JSON.parse(
        fs.readFileSync(path.join(tmpDir, "launcher-session.json"), "utf8"),
      ) as { sessionId: string; cwd: string };
      expect(saved.cwd).toBe(otherDir);
      expect(saved.sessionId).toBe(sessionArg(recs[0].claudeArgs).id);
    } finally {
      await sup.stop();
    }
  }, 30_000);

  describe("persisting the folder (only on explicit intent)", () => {
    for (const op of ["relaunch", "startFresh"] as const) {
      it(`${op}() persists a folder the caller explicitly asked to keep`, async () => {
        await writeClaudeIntegration();
        const otherDir = makeSpawnDir();
        const sup = createSupervisor({ integrationsBase: tmpDir });
        try {
          await sup[op](otherDir, { persistCwd: true });
          await spawnsInOrder(1);
          // Without this, `scheduleRestart` → `buildPlan()` (no override) reads
          // the OLD value and undoes the move on the first crash.
          expect((await readClaudeEntry())?.workingDirectory).toBe(otherDir);
        } finally {
          await sup.stop();
        }
      }, 30_000);

      it(`${op}() does NOT persist a folder the caller merely passed through`, async () => {
        // The recovery chip sends dirname(activeDocumentPath) whenever a tab is
        // open. Durably repointing Claude off that guess would mean clicking
        // "Restart Claude Code" with a stray note open moves Claude forever.
        await writeClaudeIntegration();
        const otherDir = makeSpawnDir();
        const sup = createSupervisor({ integrationsBase: tmpDir });
        try {
          await sup[op](otherDir);
          const recs = await spawnsInOrder(1);
          expect(recs[0].cwd).toBe(otherDir); // moved for THIS spawn...
          expect((await readClaudeEntry())?.workingDirectory).toBe(spawnDir); // ...only
        } finally {
          await sup.stop();
        }
      }, 30_000);
    }

    it("an unresolvable override is neither persisted nor silent", async () => {
      // TOCTOU: the route home-confines and realpaths the request, then the
      // folder is renamed / the share drops / AV holds `realpathSync` before
      // `buildPlan` resolves it. The spawn falls back to home, so persisting
      // the request would durably overwrite the user's project directory with
      // a folder Claude is not running in.
      //
      // The `workingDirectory` assertion is a regression guard carried over
      // from the pre-fix `resolved === null` early return; the console.error
      // assertion is the new behaviour — this was the only untraced branch in
      // a change whose stated purpose is removing exactly that.
      await writeClaudeIntegration();
      const gone = path.join(os.tmpdir(), `tandem-gone-${Date.now()}`);
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sup = createSupervisor({ integrationsBase: tmpDir });
      try {
        // The spawn itself fails (homedir has no stub) — irrelevant, the
        // persist is awaited first.
        await sup.relaunch(gone, { persistCwd: true });
        expect((await readClaudeEntry())?.workingDirectory).toBe(spawnDir);
        const lines = errSpy.mock.calls.flat().filter((a): a is string => typeof a === "string");
        expect(lines.some((l) => l.includes(gone) && l.includes("could not be resolved"))).toBe(
          true,
        );
        // One event, one line: the spawn-side confinement line is for the saved
        // workingDirectory only, so a failed override must not add it.
        expect(lines.some((l) => l.includes("[Launcher] workingDirectory "))).toBe(false);
      } finally {
        errSpy.mockRestore();
        await sup.stop();
      }
    }, 30_000);

    it("an unresolvable override is logged with its control characters stripped", async () => {
      // The requested path is caller-supplied, so a raw newline in it would
      // forge a second `[Launcher]` line in the log.
      await writeClaudeIntegration();
      const forged = `${path.join(os.tmpdir(), `tandem-gone-${Date.now()}`)}\n[Launcher] forged`;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const sup = createSupervisor({ integrationsBase: tmpDir });
      try {
        await sup.relaunch(forged, { persistCwd: true });
        const lines = errSpy.mock.calls
          .flat()
          .filter((a): a is string => typeof a === "string" && a.includes("could not be resolved"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("[Launcher] forged");
        expect(lines[0]).not.toContain("\n");
      } finally {
        errSpy.mockRestore();
        await sup.stop();
      }
    }, 30_000);

    it("a bare relaunch leaves an unset working directory unset", async () => {
      // Needs the key absent: with it set to spawnDir, a bare relaunch resolves
      // to spawnDir and the unchanged-value early return makes the write a
      // no-op regardless, so the assertion could not fail. The spawn itself
      // fails (homedir has no stub) — irrelevant, the persist is awaited first.
      await writeClaudeIntegration(null);
      const sup = createSupervisor({ integrationsBase: tmpDir });
      try {
        await sup.relaunch();
        expect(await readClaudeEntry()).toBeDefined();
        expect("workingDirectory" in ((await readClaudeEntry()) ?? {})).toBe(false);
      } finally {
        await sup.stop();
      }
    }, 30_000);
  });

  it("a crash-restart lands in the persisted folder, and resumes there", async () => {
    // The headline behaviour. Asserting the persisted CONFIG value is a proxy;
    // this asserts the thing the bug report is about — where Claude actually
    // comes back. Everything between the stored field and the spawn's cwd
    // (`readIntegration`'s predicate, `resolveCwd`, `resolveSafeCwd`) is only
    // exercised here.
    await writeClaudeIntegration();
    const otherDir = makeSpawnDir();
    const sup = createSupervisor({ integrationsBase: tmpDir, restartBackoffsMs: [50] });
    try {
      await sup.relaunch(otherDir, { persistCwd: true });
      const [first] = await spawnsInOrder(1);
      expect(first.cwd).toBe(otherDir);

      process.kill(first.pid);

      const recs = await waitFor(
        () => {
          const all = recordsWithPrefix<SpawnRecord>("spawn-");
          return all.length >= 2 ? all : null;
        },
        "the supervisor to auto-restart after a crash",
        15_000,
      );
      const second = recs.find((r) => r.pid !== first.pid);
      if (!second) throw new Error("no second spawn record");

      // Before the fix this was spawnDir — the folder the user moved out of.
      expect(second.cwd).toBe(otherDir);
      // And the relocated conversation is resumable from its new home, which is
      // the whole product claim.
      const secondArg = sessionArg(second.claudeArgs);
      expect(secondArg.flag).toBe("--resume");
      expect(secondArg.id).toBe(sessionArg(first.claudeArgs).id);
    } finally {
      await sup.stop();
    }
  }, 40_000);

  it("a fresh supervisor resumes into the persisted folder at boot", async () => {
    // The "across a Tandem restart" half of the claim, and the path a Settings
    // working-directory edit takes: a NEW supervisor over the same appData,
    // started with no override at all.
    await writeClaudeIntegration();
    const otherDir = makeSpawnDir();
    const first = createSupervisor({ integrationsBase: tmpDir });
    let firstRec: SpawnRecord;
    try {
      await first.relaunch(otherDir, { persistCwd: true });
      [firstRec] = await spawnsInOrder(1);
    } finally {
      await first.stop();
    }

    const second = createSupervisor({ integrationsBase: tmpDir });
    try {
      await second.start();
      const recs = await spawnsInOrder(2);
      const bootRec = recs.find((r) => r.pid !== firstRec.pid);
      if (!bootRec) throw new Error("no boot spawn record");
      expect(bootRec.cwd).toBe(otherDir);
      expect(sessionArg(bootRec.claudeArgs).flag).toBe("--resume");
    } finally {
      await second.stop();
    }
  }, 40_000);
});

/**
 * The no-arm clause (D-4).
 *
 * Every other assertion in this file compares a written turn against the
 * constant it came from, so all of them stay green if the constant is emptied.
 * These pin the CONTENT, which is the part that has to reach a model.
 */
/**
 * #1822 item 4a. The saved `workingDirectory` is writable through
 * `POST /api/integrations` and by hand, which the HTTP routes' home confinement
 * never saw, so the spawn used to go wherever that file pointed. It is now
 * confined like the routes, and a value it cannot use falls back to home with
 * one log line and a reason on `status()` — the launch itself never fails.
 *
 * Asserted on the spawn record's `cwd` (what the child actually ran in), not on
 * `status().cwd`, which races the spawn.
 */
describe("launcher — the saved working directory is home-confined", () => {
  let fakeHome: string;

  /** A realpath'd temp dir carrying the stub under the pid-name trick. */
  function stubDir(dir: string): string {
    fs.copyFileSync(STUB_SOURCE, path.join(dir, String(process.pid)));
    return fs.realpathSync(dir);
  }

  beforeEach(() => {
    fakeHome = stubDir(fs.mkdtempSync(path.join(os.tmpdir(), "stream-json-home-")));
    extraDirs.push(fakeHome);
  });

  async function firstSpawn(): Promise<SpawnRecord> {
    const [rec] = await waitFor(() => {
      const recs = recordsWithPrefix<SpawnRecord>("spawn-");
      return recs.length >= 1 ? recs : null;
    }, "a spawn record");
    return rec;
  }

  const confinementLines = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls
      .flat()
      .filter(
        (a): a is string => typeof a === "string" && a.includes("[Launcher] workingDirectory "),
      );

  it("falls back to home, with one log line and an outside-home reason, for a directory outside home", async () => {
    const outsideDir = stubDir(fs.mkdtempSync(path.join(os.tmpdir(), "stream-json-outside-")));
    extraDirs.push(outsideDir);
    await writeClaudeIntegration(outsideDir);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sup = createSupervisor({ integrationsBase: tmpDir, homeOverride: fakeHome });
    try {
      await sup.startFresh();
      const rec = await firstSpawn();
      expect(rec.cwd).toBe(fakeHome);
      const lines = confinementLines(errSpy);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("not inside home");
      expect(sup.status().workingDirectoryIgnored).toEqual({
        reason: "outside-home",
        workingDirectory: outsideDir,
      });
    } finally {
      errSpy.mockRestore();
      await sup.stop();
    }
    // It describes the LAST launch, so a stop does not clear it.
    expect(sup.status().workingDirectoryIgnored?.reason).toBe("outside-home");
  }, 30_000);

  it("falls back to home with an unresolvable reason for an in-home folder that no longer exists", async () => {
    const gone = path.join(fakeHome, "deleted-project");
    await writeClaudeIntegration(gone);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sup = createSupervisor({ integrationsBase: tmpDir, homeOverride: fakeHome });
    try {
      await sup.startFresh();
      const rec = await firstSpawn();
      expect(rec.cwd).toBe(fakeHome);
      expect(confinementLines(errSpy)).toHaveLength(1);
      // The held version said "outside home" here, which was wrong for this case.
      expect(sup.status().workingDirectoryIgnored).toEqual({
        reason: "unresolvable",
        workingDirectory: gone,
      });
    } finally {
      errSpy.mockRestore();
      await sup.stop();
    }
  }, 30_000);

  it("spawns in a directory inside home, silently, and reports nothing ignored", async () => {
    const insideDir = path.join(fakeHome, "project");
    fs.mkdirSync(insideDir);
    const inside = stubDir(insideDir);
    await writeClaudeIntegration(inside);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sup = createSupervisor({ integrationsBase: tmpDir, homeOverride: fakeHome });
    try {
      await sup.startFresh();
      const rec = await firstSpawn();
      expect(rec.cwd).toBe(fs.realpathSync(insideDir));
      expect(confinementLines(errSpy)).toHaveLength(0);
      expect("workingDirectoryIgnored" in sup.status()).toBe(false);
    } finally {
      errSpy.mockRestore();
      await sup.stop();
    }
  }, 30_000);
});

describe("the supervisor's turns tell a launched session not to self-arm", () => {
  it("carries the clause on the bootstrap turn", () => {
    expect(SUPERVISOR_INITIAL_PROMPT).toContain(SUPERVISOR_NO_ARM_CLAUSE);
  });

  it("carries it on the wake turn too, which is the load-bearing half", () => {
    // The bootstrap prompt is documented fresh-spawns-only, so a RESUMED
    // session never sees it — and a resumed session is exactly one that has run
    // long enough to have read the skill and considered arming. On the wake
    // turn it also survives a context compaction.
    expect(SUPERVISOR_WAKE_PROMPT).toContain(SUPERVISOR_NO_ARM_CLAUSE);
  });

  it("still tells the session to pull, which is what actually delivers", () => {
    // Guards against the clause displacing the instruction it accompanies.
    expect(SUPERVISOR_INITIAL_PROMPT).toContain("tandem_checkInbox");
    expect(SUPERVISOR_WAKE_PROMPT).toContain("tandem_checkInbox");
  });

  it("tells both turns to do no work the user didn't ask for", () => {
    // Bryan, 2026-10-12: no review without the user asking. The wake turn is
    // the one a resumed or compacted session actually sees.
    expect(SUPERVISOR_INITIAL_PROMPT).toContain(SUPERVISOR_NO_UNASKED_WORK_CLAUSE);
    expect(SUPERVISOR_WAKE_PROMPT).toContain(SUPERVISOR_NO_UNASKED_WORK_CLAUSE);
    // The greeting (#2197) is the ONE unasked turn, and still carries the
    // clause for everything after the hello.
    expect(SUPERVISOR_GREETING_PROMPT).toContain(SUPERVISOR_NO_UNASKED_WORK_CLAUSE);
    expect(SUPERVISOR_NO_UNASKED_WORK_CLAUSE).toContain("unless the user asked you to");
    // An accept/dismiss wakes the session into a non-empty inbox that asks
    // for nothing; the tutorial invites exactly those clicks.
    expect(SUPERVISOR_NO_UNASKED_WORK_CLAUSE).toContain("accept or dismiss is not a request");
    // The bootstrap answers replies too, since it discharges an owed wake.
    expect(SUPERVISOR_NO_UNASKED_WORK_CLAUSE).toContain("replies");
  });

  it("lets the session answer chat and open a document on request with none open", () => {
    // Bryan: "the desired behavior is that tandem's claude can open documents
    // for the user, even if none are already open". #2193's first wording told
    // a no-document session to "just wait", which forbade that.
    expect(SUPERVISOR_NO_UNASKED_WORK_CLAUSE).not.toContain("do not open one");
    expect(SUPERVISOR_NO_UNASKED_WORK_CLAUSE).not.toContain("just wait");
    expect(SUPERVISOR_NO_UNASKED_WORK_CLAUSE).toContain(
      "Chat reaches you even when no document is open",
    );
    expect(SUPERVISOR_NO_UNASKED_WORK_CLAUSE).toContain(
      "if the user asks you to open a file, open it with tandem_open",
    );
  });

  it("names Monitor explicitly, so the instruction is actionable", () => {
    expect(SUPERVISOR_NO_ARM_CLAUSE).toContain("Monitor");
  });
});

describe("SUPERVISOR_GREETING_PROMPT (#2197)", () => {
  it("reads the inbox before greeting, so a user who already wrote gets an answer", () => {
    const inbox = SUPERVISOR_GREETING_PROMPT.indexOf("tandem_checkInbox");
    const greet = SUPERVISOR_GREETING_PROMPT.indexOf("say hello in the chat with tandem_reply");
    expect(inbox).toBeGreaterThan(-1);
    expect(greet).toBeGreaterThan(inbox);
    // The hello goes to the chat even when what was waiting was a comment:
    // a hello left in a thread is one the user may never see.
    expect(SUPERVISOR_GREETING_PROMPT).toMatch(/even if what was waiting was a comment/);
    expect(SUPERVISOR_GREETING_PROMPT).toContain("you wait to be asked");
  });

  it("claims no 'first session' — the v1.0 re-arm reaches existing users", () => {
    expect(SUPERVISOR_GREETING_PROMPT).not.toMatch(/first session/i);
  });

  it("asks for one hello, nothing else unasked: no review, no opening documents", () => {
    expect(SUPERVISOR_GREETING_PROMPT).toMatch(/say hello to the user once/);
    // The greeting's own text, before the shared clause (which itself names
    // "review" only to forbid it).
    const own = SUPERVISOR_GREETING_PROMPT.slice(
      0,
      SUPERVISOR_GREETING_PROMPT.indexOf(SUPERVISOR_NO_UNASKED_WORK_CLAUSE),
    );
    expect(own).not.toMatch(/review|annotate|open a/i);
  });
});
