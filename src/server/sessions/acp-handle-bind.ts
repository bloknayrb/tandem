import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * How a managed agent's MCP connection is recognised (ADR-060).
 *
 * Parallel to `owner-handle-bind.ts`, which is Claude Code's and needs a
 * Claude session id. Each spawn of a managed agent mints a fresh `acp_<hex>`
 * handle, and Tandem puts it in the `X-Tandem-Acp-Handle` header of the one
 * MCP server it names to the agent. A connection carrying the current handle
 * is the agent Tandem runs: it answers as the `tandem` owner record, and every
 * tool call it makes passes `acp-tool-gate.ts`. A connection carrying any
 * other handle is refused rather than treated as an ordinary app, so a child
 * that outlives its spawn cannot come back as "another session".
 */

const ACP_HANDLE_RE = /^acp_[0-9a-f]{32}$/;

/** How long a run may be without a connection before it counts as cut off. */
export const ACP_UNBOUND_GRACE_MS = 3_000;

/** How many connections one spawn may hold at once (a repeat is normal). */
export const MAX_ACP_CONNECTIONS = 8;

export interface AcpSpawnBind {
  readonly serial: number;
  readonly handle: string;
}

interface AcpSpawnState {
  readonly serial: number;
  readonly handleBuf: Buffer;
  readonly bound: Set<string>;
  readonly onFirstBind?: () => void;
  readonly onUnbound?: () => void;
  everBound: boolean;
}

let nextSerial = 1;
let current: AcpSpawnState | null = null;
let closeConnection: ((mcpSessionId: string) => void) | undefined;

export function mintAcpHandle(): string {
  return `acp_${randomBytes(16).toString("hex")}`;
}

/** Register a spawn's handle and make it the current one. `onFirstBind` runs
 *  once, after the first connection carrying it has its owner record;
 *  `onUnbound` when it has had none for {@link ACP_UNBOUND_GRACE_MS} since. */
export function registerAcpSpawn(
  opts: { onFirstBind?: () => void; onUnbound?: () => void } = {},
): AcpSpawnBind {
  if (current) endAcpSpawn(current);
  const handle = mintAcpHandle();
  current = {
    serial: nextSerial++,
    handleBuf: Buffer.from(handle, "utf8"),
    bound: new Set(),
    everBound: false,
    ...(opts.onFirstBind ? { onFirstBind: opts.onFirstBind } : {}),
    ...(opts.onUnbound ? { onUnbound: opts.onUnbound } : {}),
  };
  return { serial: current.serial, handle };
}

/**
 * Revoke a spawn: its handle stops working and its connections are closed, in
 * that order and before this returns. Called at the START of every stop, so a
 * child still shutting down can neither act nor count as somebody. Idempotent.
 */
export function endAcpSpawn(spawn: Pick<AcpSpawnBind, "serial">): void {
  const state = current;
  if (!state || state.serial !== spawn.serial) return;
  current = null;
  state.handleBuf.fill(0);
  const bound = [...state.bound];
  state.bound.clear();
  for (const id of bound) {
    try {
      closeConnection?.(id);
    } catch (err) {
      console.error("[Tandem][ACP] closing an ended agent's connection failed:", err);
    }
  }
}

/** Whether `serial` is the spawn whose handle works now. */
export function isCurrentAcpSpawn(serial: number): boolean {
  return current?.serial === serial;
}

export interface AcpBindCandidate {
  readonly serial: number;
}

/** Constant-time check of a presented handle against the current spawn. */
export function judgeAcpBind(rawHandle: string | undefined): AcpBindCandidate | null {
  if (rawHandle === undefined || !ACP_HANDLE_RE.test(rawHandle) || !current) return null;
  if (current.bound.size >= MAX_ACP_CONNECTIONS) return null;
  const presented = Buffer.from(rawHandle, "utf8");
  if (presented.length !== current.handleBuf.length) return null;
  return timingSafeEqual(presented, current.handleBuf) ? { serial: current.serial } : null;
}

/** Record the connection once it is registered; false when the spawn ended
 *  meanwhile. The caller sets its owner record in the same synchronous run.
 *  The spawn's handle is the identity; the transport id only counts which of
 *  its connections are still open, so nothing outlives the transport. */
export function confirmAcpBind(candidate: AcpBindCandidate, mcpSessionId: string): boolean {
  const state = current;
  if (!state || state.serial !== candidate.serial) return false;
  state.bound.add(mcpSessionId);
  if (!state.everBound) {
    state.everBound = true;
    queueMicrotask(() => {
      if (current === state) state.onFirstBind?.();
    });
  }
  return true;
}

export function noteAcpBoundTransportRemoved(mcpSessionId: string): void {
  const state = current;
  if (!state?.bound.delete(mcpSessionId) || state.bound.size > 0) return;
  setTimeout(() => {
    if (current === state && state.bound.size === 0) state.onUnbound?.();
  }, ACP_UNBOUND_GRACE_MS).unref();
}

/** How to close one MCP connection (the registry's, wired by the MCP server). */
export function setAcpConnectionCloser(closer: ((mcpSessionId: string) => void) | undefined): void {
  closeConnection = closer;
}

export function resetAcpHandleBindForTests(): void {
  current?.handleBuf.fill(0);
  current = null;
  closeConnection = undefined;
}
