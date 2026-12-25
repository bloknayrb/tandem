/**
 * Free Tandem's ports without ending anyone else's program.
 *
 * A Tandem that was cut off can leave its server on the ports, so a start ends
 * that one. It used to end whatever was there: another program lost its work
 * without a question. Now only a process that is certainly Tandem's is ended,
 * and any other holder is reported so the user can close it. Every doubt,
 * including a lookup that fails, means "not ours". A `tandem` from npm is a
 * plain `node` to the system: one that hangs is reported as that, and one that
 * still answers as another Tandem, because its user may be working in it.
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { loopbackFetch } from "../shared/loopback-fetch.js";
import { probeProcessIdentity } from "./annotations/process-identity.js";
import {
  hasHiddenNetstatListener,
  isTauriSidecar,
  parseLsofPids,
  parseNetstatListeningPids,
  parseSsPid,
  systemBin,
  tryBind,
} from "./platform.js";

const execFileAsync = promisify(execFile);

/** Bounds each `netstat` / `lsof` / `taskkill`, so a wedged one can't stop a start. */
const TOOL_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 1_000;
const POLL_MS = 300;
/** How long another program gets to let go: it may be closing right now. */
const FOREIGN_GRACE_MS = 3_000;
/**
 * How long an ended or closing Tandem, or Windows itself, gets to release a
 * port. Windows can keep it for several seconds after an update. The desktop
 * shell times a start from outside: `HEALTH_TIMEOUT` in
 * `src-tauri/src/sidecar.rs` must stay well above this.
 */
const RELEASE_TIMEOUT_MS = 15_000;

/** The marker `/health` carries, so no other program's health check passes for ours. */
export const HEALTH_APP_ID = "tandem";

/** What a report calls a Tandem, whose program name would not say what to close. */
const RUNNING_TANDEM = "another Tandem";
const DESKTOP_TANDEM = "the Tandem desktop app";
/** In the desktop app, `DESKTOP_TANDEM` would name the window the user is looking at. */
const OTHER_SERVER = "another Tandem server";

/** A program on one of the ports. `pid` and `name` are null when the system won't say. */
export interface PortHolder {
  port: number;
  pid: number | null;
  name: string | null;
}

export interface Listeners {
  pids: number[];
  /** Something listens, but the system does not say what. */
  hidden: boolean;
}

export interface TandemHealth {
  pid: number;
  closing: boolean;
}

/** The outside world, so the rules can be tested without ending real processes. */
export interface ReclaimDeps {
  /**
   * This start is the desktop app's own, so another desktop server on the ports
   * is its leftover. Any other start leaves that one alone: it may be serving
   * the user's open documents, which only its own `/health` port can tell.
   */
  desktop: boolean;
  canBind(port: number): Promise<boolean>;
  listeners(port: number): Promise<Listeners>;
  executableName(pid: number): Promise<string | null>;
  health(): Promise<TandemHealth | null>;
  end(pid: number): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** `node-sidecar` is the name of the Node that only the desktop app ships. */
export function isDesktopSidecarName(name: string | null): boolean {
  return name !== null && /^node-sidecar(-[\w.-]+)?(\.exe)?$/i.test(name);
}

/**
 * Make `ports` free, or say who is in the way. An empty answer means nothing
 * known stands in the way; the bind that follows still has the last word.
 *
 * Whether a port is free is decided by binding it, never by the list of
 * listeners: a program on `[::1]` or a VPN address is listed but not in the way.
 */
export async function reclaimPorts(
  ports: readonly number[],
  deps: ReclaimDeps,
): Promise<PortHolder[]> {
  const seen: Seen = { ended: new Set(), closing: new Set() };
  const results = await Promise.all(ports.map((port) => reclaimPort(port, deps, seen)));
  return results.flat();
}

/** What one start has learned about processes, shared by its ports: one Tandem holds both. */
interface Seen {
  ended: Set<number>;
  /** Said that it was closing. It stops answering before it lets go of its last port. */
  closing: Set<number>;
}

async function reclaimPort(port: number, deps: ReclaimDeps, seen: Seen): Promise<PortHolder[]> {
  const start = deps.now();
  let blockedSince: number | null = null;
  for (;;) {
    if (await deps.canBind(port)) return [];
    const { ours, others, hidden } = await classify(port, deps, seen);
    const now = deps.now();
    const waited = now - start;

    for (const { pid } of ours) {
      const saving = seen.closing.has(pid) && waited < RELEASE_TIMEOUT_MS / 2;
      if (saving || seen.ended.has(pid)) continue;
      seen.ended.add(pid);
      console.error(`[Tandem] Ending a leftover Tandem (PID ${pid}) on port ${port}`);
      await deps.end(pid);
    }

    // Counted from when a stranger stands alone in the way, not from the start:
    // a Tandem that is going may leave a moment when nobody is listed.
    const blocked = ours.length === 0 && (others.length > 0 || hidden);
    blockedSince = blocked ? (blockedSince ?? now) : null;
    if (blockedSince !== null && now - blockedSince >= FOREIGN_GRACE_MS) {
      return others.length > 0 ? others : [{ port, pid: null, name: null }];
    }
    // `ours` that would not end (another account's, say) is the user's to close.
    // Nothing listed is Windows still releasing the port: let the bind decide.
    if (waited >= RELEASE_TIMEOUT_MS) return [...ours, ...others];
    await deps.sleep(POLL_MS);
  }
}

async function classify(port: number, deps: ReclaimDeps, seen: Seen) {
  const [{ pids, hidden }, health] = await Promise.all([deps.listeners(port), deps.health()]);
  if (health?.closing) seen.closing.add(health.pid);
  const ours: (PortHolder & { pid: number })[] = [];
  const others: PortHolder[] = [];
  for (const pid of pids) {
    // Never this process, whatever the lookup says.
    if (pid === process.pid) continue;
    const exe = await deps.executableName(pid);
    const sidecar = isDesktopSidecarName(exe);
    const name = sidecar ? (deps.desktop ? OTHER_SERVER : DESKTOP_TANDEM) : exe;
    if (seen.closing.has(pid) || (deps.desktop && sidecar)) {
      ours.push({ port, pid, name });
    } else {
      // A Tandem started from a terminal is somebody's, with their documents
      // open. It runs as plain `node`, which would not tell the user what to close.
      others.push({ port, pid, name: health?.pid === pid && !sidecar ? RUNNING_TANDEM : name });
    }
  }
  return { ours, others, hidden };
}

/** Read a Tandem's `/health`, or null for silence and for any other program's answer. */
export async function readTandemHealth(mcpPort: number): Promise<TandemHealth | null> {
  try {
    const res = await loopbackFetch(`http://127.0.0.1:${mcpPort}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown> | null;
    if (body?.app !== HEALTH_APP_ID) return null;
    if (typeof body.pid !== "number" || !Number.isInteger(body.pid)) return null;
    return { pid: body.pid, closing: body.status === "shutting-down" };
  } catch {
    return null;
  }
}

/**
 * A closing Tandem's pid is one this start may end, so it counts only when that
 * process alone holds the MCP port: any program can answer with another's pid.
 */
async function trustedHealth(mcpPort: number): Promise<TandemHealth | null> {
  const health = await readTandemHealth(mcpPort);
  if (!health?.closing) return health;
  const { pids } = await systemListeners(mcpPort);
  return pids.length > 0 && pids.every((pid) => pid === health.pid) ? health : null;
}

/**
 * The file name of the program a process runs. On Linux from the executable
 * link, because Node 24 and later report themselves as `MainThread`.
 */
export async function executableName(pid: number): Promise<string | null> {
  if (process.platform === "linux") {
    try {
      const exe = await fs.readlink(`/proc/${pid}/exe`);
      // Linux adds this once an update has replaced the file.
      return path.basename(exe.replace(/ \(deleted\)$/, ""));
    } catch {
      // Another account's process: only its short name is readable.
    }
  }
  const identity = await probeProcessIdentity(pid);
  return identity.kind === "name" ? path.basename(identity.name) : null;
}

async function run(tool: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(tool, args, {
    encoding: "utf-8",
    timeout: TOOL_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

async function systemListeners(port: number): Promise<Listeners> {
  if (process.platform === "win32") {
    const out = await run(systemBin("netstat.exe"), ["-ano"]).catch(() => "");
    return {
      pids: parseNetstatListeningPids(out, port),
      hidden: hasHiddenNetstatListener(out, port),
    };
  }
  let pids: number[];
  try {
    pids = parseLsofPids(await run("lsof", ["-ti", `TCP:${port}`, "-sTCP:LISTEN"]));
  } catch {
    // lsof is missing, or found nothing it may show.
    const pid = parseSsPid(await run("ss", ["-tlnp", `sport = :${port}`]).catch(() => ""));
    pids = pid === null ? [] : [pid];
  }
  // The bind just failed, and off Windows only a live listener does that.
  return { pids, hidden: pids.length === 0 };
}

async function endProcess(pid: number): Promise<void> {
  try {
    if (process.platform === "win32") {
      await run(systemBin("taskkill.exe"), ["/PID", String(pid), "/F"]);
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch (err) {
    // Already gone, or not allowed. The port decides which.
    console.error(
      `[Tandem] Could not end PID ${pid}: ${err instanceof Error ? err.message.trim() : err}`,
    );
  }
}

export function systemReclaimDeps(mcpPort: number): ReclaimDeps {
  return {
    desktop: isTauriSidecar(),
    // Any other refusal (Windows reserving the port, say) is the real bind's to report.
    canBind: (port) => tryBind(port).catch(() => true),
    listeners: systemListeners,
    executableName,
    health: () => trustedHealth(mcpPort),
    end: endProcess,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
  };
}

/** The desktop shell reads the holders from the line that starts with this. */
export const PORT_HELD_PREFIX = "[Tandem] PORT_HELD ";

/** What the user reads in a terminal, and what the desktop shell reads. */
export function portHeldLines(holders: readonly PortHolder[]): string[] {
  const who = holders.map(({ port, pid, name }) => {
    if (pid === null) return `another program is using port ${port}`;
    return `${name ?? "another program"} (PID ${pid}) is using port ${port}`;
  });
  return [
    `[Tandem] Tandem could not start: ${who.join(", and ")}. ` +
      `Close it and start Tandem again, or run Tandem on different ports: ` +
      `see "Port already in use" in docs/troubleshooting.md ` +
      `(TANDEM_PORT, TANDEM_MCP_PORT and TANDEM_URL all have to match).`,
    PORT_HELD_PREFIX + JSON.stringify(holders),
  ];
}
