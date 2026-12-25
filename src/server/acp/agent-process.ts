import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  ACP_AGENT_NAMES,
  type AcpErrorCode,
  TANDEM_ACP_HANDLE_HEADER,
} from "../../shared/acp/contract.js";
import { accountHome } from "../../shared/integrations/account-home.js";
import { ReaperNeedsDesktopAppError } from "../launcher/reaper-path.js";
import { loopbackBaseUrl } from "../launcher/run-files.js";
import { type AcpSpawnBind, endAcpSpawn, registerAcpSpawn } from "../sessions/acp-handle-bind.js";
import type { AcpAgentAdapter, AcpLaunchResolution, AcpSpawnContext } from "./adapters/types.js";
import { type AcpCallBook, createCallBook } from "./call-book.js";
import { exitedWithin, hasExited, type StopTimings, stopAcpChild } from "./child-stop.js";
import {
  type AcpHttpMcpServer,
  AcpInitializeResultSchema,
  AcpSessionNewResultSchema,
  type AcpSessionUpdateParams,
  AcpSessionUpdateParamsSchema,
  initializeParams,
} from "./protocol.js";
import { AcpRpcError, type AcpTransport, createAcpTransport } from "./transport.js";

/**
 * The managed agent's process (ADR-060): the only place that starts one, and
 * it never has two.
 *
 * A run is usable only once four things hold: it answered `initialize`, opened
 * a session, reports that it runs under Tandem's limits, and its MCP connection
 * bound with this run's handle. Anything less is stopped.
 *
 * Starts and stops queue on one lock. A stop takes effect before it queues: the
 * handle is revoked and the connection closed at once, which also ends a start
 * that is still waiting for one of those four.
 */

const HANDSHAKE_TIMEOUT_MS = 30_000;
/** With any plugin of the user's, OpenCode 1.x first downloads a helper package:
 * 93 s seen on a slow machine, and offline it gives up after about 70 s. */
const NEW_SESSION_TIMEOUT_MS = 150_000;
const BIND_TIMEOUT_MS = 60_000;
/** How long a dead connection's child gets to exit by itself, so its own
 *  last words name the cause. */
const LAST_WORDS_MS = 1_000;
const STDERR_TAIL_LIMIT = 4_096;
/** ACP's own "sign in first". */
const AUTH_REQUIRED = -32000;

/** Why there is no usable run. `stopped`: somebody asked for a stop meanwhile. */
export interface AcpStartFailure {
  code: AcpErrorCode | "stopped" | "gate-closed";
  detail?: string;
}

/** A usable run. */
export interface AcpRun {
  readonly serial: number;
  readonly sessionId: string;
  readonly serverName: string;
  readonly transport: AcpTransport;
  readonly agentLabel: string;
  /** The agent this run is of, whatever has been chosen since. */
  readonly adapter: AcpAgentAdapter;
  readonly calls: AcpCallBook;
}

export interface AcpProcessDeps {
  /** The agent to start, asked at every start. */
  adapter: () => AcpAgentAdapter;
  appDataDir: string;
  /** What the listener actually bound, or null before it has. */
  mcpAddress: () => { address: string; port: number } | null;
  reaperPath: () => string;
  baseEnv: () => NodeJS.ProcessEnv;
  /** Asked right before the spawn. */
  mayStart: () => boolean;
  /** The run's MCP connection has its owner record (first time only). */
  onBound: () => void;
  /** The run's last MCP connection has been gone for a while. */
  onUnbound: () => void;
  onUpdate: (params: AcpSessionUpdateParams, run: AcpRun) => void;
  onRequest: (method: string, params: unknown, run: AcpRun | null) => Promise<unknown>;
  /** A usable run ended by itself. Its child is gone when this is called. */
  onLost: (failure: AcpStartFailure) => void;
  homeDir?: string;
  bindTimeoutMs?: number;
  stopTimings?: StopTimings;
}

export interface AcpProcess {
  current(): AcpRun | null;
  ensureReady(): Promise<{ ok: true; run: AcpRun } | { ok: false; failure: AcpStartFailure }>;
  /** False when the child would not exit; nothing else may start then. */
  stop(): Promise<boolean>;
}

interface Spawned {
  readonly adapter: AcpAgentAdapter;
  readonly proc: ChildProcess;
  readonly bind: AcpSpawnBind;
  readonly context: AcpSpawnContext;
  readonly launch: Extract<AcpLaunchResolution, { ok: true }>;
  readonly transport: AcpTransport;
  readonly bound: Promise<void>;
  readonly closed: Promise<void>;
  stderrTail: string;
  run: AcpRun | null;
  /** Set once something is known to be wrong, so a vaguer cause never wins. */
  failure?: AcpStartFailure;
  ending: boolean;
}

class StartError extends Error {
  constructor(readonly failure: AcpStartFailure) {
    super(failure.code);
  }
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One of the agent's project files in a folder above `dir`, home apart. */
export function strayProjectFile(
  dir: string,
  names: readonly string[],
  homes: readonly string[],
): string | undefined {
  const own = homes.map((home) => path.resolve(home));
  for (let at = path.dirname(path.resolve(dir)); ; at = path.dirname(at)) {
    if (!own.includes(at)) {
      for (const name of names) {
        const found = path.join(at, name);
        if (lstatSync(found, { throwIfNoEntry: false })) return found;
      }
    }
    if (at === path.dirname(at)) return undefined;
  }
}

/** The mode an agent reports with its session or in a later update. */
function modeOf(report: {
  sessionUpdate?: string;
  currentModeId?: string;
  configOptions?: Array<{ id: string; currentValue?: unknown }>;
}): unknown {
  return report.sessionUpdate === "current_mode_update"
    ? report.currentModeId
    : report.configOptions?.find((o) => o.id === "mode")?.currentValue;
}

const mcpServer = (ctx: AcpSpawnContext): AcpHttpMcpServer => ({
  type: "http",
  name: ctx.serverName,
  url: ctx.mcpUrl,
  headers: [{ name: TANDEM_ACP_HANDLE_HEADER, value: ctx.acpHandle }],
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export function createAcpProcess(deps: AcpProcessDeps): AcpProcess {
  let spawned: Spawned | null = null;
  let stopCount = 0;
  /** Fires when a stop overtakes the start under way. */
  let starting: AbortController | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = chain.then(fn);
    chain = result.catch(() => {});
    return result;
  };

  /** From here on the agent can neither act nor count as somebody. */
  const cutOff = (s: Spawned): void => {
    s.ending = true;
    s.run = null;
    endAcpSpawn(s.bind);
    s.transport.close("stopped");
  };

  const endChild = async (s: Spawned): Promise<boolean> => {
    cutOff(s);
    const gone = await stopAcpChild(s.proc, deps.stopTimings);
    if (gone && spawned === s) spawned = null;
    return gone;
  };

  /** The agent's own words, fit to be shown. */
  const redacted = (s: Spawned, text: string): string =>
    s.adapter.errorDetail ??
    [s.bind.handle, ...s.launch.secrets]
      .reduce((rest, secret) => rest.replaceAll(secret, "[redacted]"), text)
      .trim()
      .slice(-400);

  const causeOf = async (s: Spawned): Promise<AcpStartFailure> => {
    if (s.failure) return s.failure;
    await exitedWithin(s.proc, LAST_WORDS_MS);
    const detail = redacted(s, s.stderrTail);
    return { code: s.adapter.classifyExit(s.stderrTail), ...(detail ? { detail } : {}) };
  };

  /** The connection or the child of `s` is gone. */
  const lost = (s: Spawned): void => {
    if (s.ending || s.run === null) return; // a stop, or a start that fails by itself
    cutOff(s);
    void withLock(async () => {
      const failure = await causeOf(s);
      const gone = await endChild(s);
      deps.onLost(gone ? failure : { code: "stop-failed" });
    });
  };

  /** It answered with an error instead of a session. */
  const refusedBy = (s: Spawned, err: unknown): AcpStartFailure => {
    const signIn = err instanceof AcpRpcError && err.code === AUTH_REQUIRED;
    const detail = redacted(s, errorText(err));
    return { code: signIn ? "auth-required" : "handshake-failed", detail };
  };

  const failWith = (s: Spawned, failure: AcpStartFailure): void => {
    s.failure ??= failure;
    s.transport.close(failure.code);
  };

  const emptyWorkdir = (projectFiles: readonly string[]): string => {
    const dir = path.join(deps.appDataDir, "acp-workdir");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 1.x runs plugins it finds in its working folder and every folder above
    // it, whatever it is told, and above the user's own home folder those may
    // be somebody else's. The home folder's are the user's own.
    if (readdirSync(dir).length > 0) {
      throw new StartError({ code: "workdir-not-empty", detail: `Empty this folder: ${dir}` });
    }
    const stray = strayProjectFile(dir, projectFiles, [deps.homeDir ?? homedir(), accountHome()]);
    if (stray) {
      throw new StartError({ code: "workdir-not-empty", detail: `Move or delete this: ${stray}` });
    }
    return dir;
  };

  const spawnContext = (bind: AcpSpawnBind, workdir: string): AcpSpawnContext => {
    const base = loopbackBaseUrl(deps.mcpAddress());
    if (!base) {
      throw new StartError({ code: "spawn-failed", detail: "Tandem has no local address yet." });
    }
    const suffix = (): string => randomBytes(3).toString("hex");
    return {
      mcpUrl: `${base}/mcp`,
      acpHandle: bind.handle,
      serverName: `tandem${suffix()}`,
      agentName: `tandem${suffix()}`,
      workdir,
      env: deps.baseEnv(),
    };
  };

  const startChild = async (
    bind: AcpSpawnBind,
    bound: Promise<void>,
    asked: number,
    signal: AbortSignal,
  ): Promise<Spawned> => {
    // First: nobody should install an agent only to learn this install can't run it.
    let reaper: string;
    try {
      reaper = deps.reaperPath();
    } catch (err) {
      if (err instanceof ReaperNeedsDesktopAppError) {
        throw new StartError({ code: "needs-desktop-app" });
      }
      throw new StartError({ code: "reaper-missing", detail: errorText(err) });
    }
    const adapter = deps.adapter();
    const context = spawnContext(bind, emptyWorkdir(adapter.projectFiles));
    const launch = await adapter.resolveLaunch(context, signal);
    if (!launch.ok) throw new StartError({ code: launch.code, detail: launch.detail });
    if (asked !== stopCount) throw new StartError({ code: "stopped" });
    if (!deps.mayStart()) throw new StartError({ code: "gate-closed" });

    const proc = spawn(reaper, [String(process.pid), launch.command, ...launch.args], {
      cwd: context.workdir,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const closed = deferred();
    const s: Spawned = {
      adapter,
      proc,
      bind,
      context,
      launch,
      bound,
      closed: closed.promise,
      stderrTail: "",
      run: null,
      ending: false,
      transport: createAcpTransport({
        stdin: proc.stdin,
        stdout: proc.stdout,
        handlers: {
          onNotification: (method, params) => {
            if (method === "session/update") handleUpdate(s, params);
          },
          onRequest: (method, params) => deps.onRequest(method, params, s.run),
          onProtocolOverflow: () => failWith(s, { code: "protocol-error" }),
          onClosed: () => {
            closed.resolve();
            lost(s);
          },
        },
      }),
    };
    spawned = s;
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      s.stderrTail = (s.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });
    proc.on("error", (err) => failWith(s, { code: "spawn-failed", detail: err.message }));
    proc.on("exit", () => s.transport.close("exited"));
    return s;
  };

  const handleUpdate = (s: Spawned, params: unknown): void => {
    const parsed = AcpSessionUpdateParamsSchema.safeParse(params);
    if (!parsed.success) return;
    const { update } = parsed.data;
    const mode = modeOf(update);
    if (mode !== undefined && mode !== s.adapter.limitedMode(s.context)) {
      failWith(s, { code: "policy-not-applied" });
      return;
    }
    if (s.run?.sessionId === parsed.data.sessionId) deps.onUpdate(parsed.data, s.run);
  };

  const open = async (s: Spawned): Promise<AcpRun> => {
    const { adapter, launch, transport, context } = s;
    const hello = AcpInitializeResultSchema.parse(
      await transport.request(
        "initialize",
        initializeParams(adapter.clientCapabilities),
        HANDSHAKE_TIMEOUT_MS,
      ),
    );
    const session = AcpSessionNewResultSchema.parse(
      await transport.request(
        "session/new",
        {
          cwd: context.workdir,
          mcpServers: [mcpServer(context)],
          _meta: adapter.sessionMeta,
        },
        NEW_SESSION_TIMEOUT_MS,
      ),
    );
    if (modeOf(session) !== adapter.limitedMode(context)) {
      throw new StartError({ code: "policy-not-applied" });
    }
    await waitForBind(s);
    const refusal = await launch.recheck?.();
    if (transport.isClosed()) throw new Error("the agent went away before its first prompt");
    if (refusal) throw new StartError({ code: refusal.code, detail: refusal.detail });
    const name = ACP_AGENT_NAMES[adapter.kind];
    const version = launch.version ?? hello.agentInfo?.version;
    return {
      serial: s.bind.serial,
      sessionId: session.sessionId,
      serverName: context.serverName,
      transport,
      agentLabel: version ? `${name} ${version}` : name,
      adapter,
      calls: createCallBook(adapter, context.serverName),
    };
  };

  const waitForBind = async (s: Spawned): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), deps.bindTimeoutMs ?? BIND_TIMEOUT_MS);
    });
    const first = await Promise.race([s.bound, s.closed, late]);
    clearTimeout(timer);
    if (first === "late") throw new StartError({ code: "bind-failed" });
    if (s.transport.isClosed()) throw new Error("the agent went away before it connected");
  };

  const start = async (
    asked: number,
  ): Promise<{ ok: true; run: AcpRun } | { ok: false; failure: AcpStartFailure }> => {
    if (asked !== stopCount) return { ok: false, failure: { code: "stopped" } };
    if (spawned?.run) return { ok: true, run: spawned.run };
    // Before the first wait: a stop during it has to end this start.
    const { signal } = (starting = new AbortController());
    if (spawned && !(await endChild(spawned))) {
      return { ok: false, failure: { code: "stop-failed" } };
    }
    const firstBind = deferred();
    const bind = registerAcpSpawn({
      onFirstBind: () => {
        deps.onBound();
        firstBind.resolve();
      },
      onUnbound: () => {
        if (spawned?.run) deps.onUnbound();
      },
    });
    let s: Spawned | null = null;
    try {
      s = await startChild(bind, firstBind.promise, asked, signal);
      s.run = await open(s);
      return { ok: true, run: s.run };
    } catch (err) {
      endAcpSpawn(bind);
      let failure: AcpStartFailure;
      if (asked !== stopCount) failure = { code: "stopped" };
      else if (err instanceof StartError) failure = err.failure;
      else if (s === null) failure = { code: "spawn-failed", detail: errorText(err) };
      else if (s.transport.isClosed()) failure = await causeOf(s);
      else failure = refusedBy(s, err);
      if (s && !(await endChild(s))) failure = { code: "stop-failed" };
      return { ok: false, failure };
    }
  };

  return {
    current: () => spawned?.run ?? null,
    ensureReady: () => {
      const asked = stopCount;
      return withLock(() => start(asked));
    },
    stop: () => {
      stopCount += 1;
      starting?.abort();
      if (spawned) cutOff(spawned);
      return withLock(async () => spawned === null || hasExited(spawned.proc) || endChild(spawned));
    },
  };
}
