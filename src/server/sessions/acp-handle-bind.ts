import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Dedicated ACP owner-handle bind seam (ADR-060).
 *
 * Parallel to `owner-handle-bind.ts` (which is a Claude Code singleton requiring
 * `X-Claude-Session-Id === spawn.sessionId`). Giving Claude's handle to
 * `opencode acp` would void `docs/security.md` Route E; instead, each managed
 * ACP spawn mints a fresh `acp_<hex>` handle, registers it here, and passes it
 * over `X-Tandem-Acp-Handle` (or stdio-bridge env) so `mcp/server.ts` binds the
 * child's MCP transport to `{ ownerId: "acp:opencode", recordKind: "acp" }`.
 */

const ACP_HANDLE_RE = /^acp_[0-9a-f]{32}$/;

export interface AcpSpawnBind {
  readonly serial: number;
  readonly handle: string;
}

interface AcpSpawnState {
  readonly serial: number;
  readonly ownerId: string;
  readonly handleBuf: Buffer;
  ended: boolean;
  readonly bound: Set<string>;
}

let nextSerial = 1;
const spawns = new Map<number, AcpSpawnState>();
let current: AcpSpawnState | null = null;
let spawnEndedListener:
  | ((ownerId: string, boundMcpSessionIds: readonly string[]) => void)
  | undefined;

export function mintAcpHandle(): string {
  return `acp_${randomBytes(16).toString("hex")}`;
}

export function isAcpHandleShape(value: unknown): value is string {
  return typeof value === "string" && ACP_HANDLE_RE.test(value);
}

/** Register and activate a managed ACP spawn handle. */
export function registerAcpSpawn(opts: { agentId: string; handle?: string }): AcpSpawnBind {
  const handle = opts.handle ?? mintAcpHandle();
  const state: AcpSpawnState = {
    serial: nextSerial++,
    ownerId: opts.agentId,
    handleBuf: Buffer.from(handle, "utf8"),
    ended: false,
    bound: new Set(),
  };
  spawns.set(state.serial, state);
  current = state;
  return { serial: state.serial, handle };
}

/** Tear down an ACP spawn handle and zero its secret buffer. Idempotent. */
export function endAcpSpawn(spawn: Pick<AcpSpawnBind, "serial">): void {
  const state = spawns.get(spawn.serial);
  if (!state) return;
  const bound = [...state.bound];
  state.ended = true;
  state.bound.clear();
  state.handleBuf.fill(0);
  spawns.delete(state.serial);
  if (current === state) current = null;
  if (bound.length > 0 && spawnEndedListener) {
    try {
      spawnEndedListener(state.ownerId, bound);
    } catch (err) {
      console.error("[Tandem][ACP] spawn-ended listener failed:", err);
    }
  }
}

export interface AcpBindCandidate {
  readonly serial: number;
}

export interface AcpConfirmedOwner {
  readonly ownerId: string;
  readonly recordKind: "acp";
}

/** Constant-time validation of an `X-Tandem-Acp-Handle` header against the current ACP spawn. */
export function judgeAcpBind(rawHandle: string | undefined): AcpBindCandidate | null {
  if (!isAcpHandleShape(rawHandle)) return null;
  const spawn = current;
  if (!spawn || spawn.ended) return null;
  const presented = Buffer.from(rawHandle, "utf8");
  if (presented.length !== spawn.handleBuf.length) return null;
  if (!timingSafeEqual(presented, spawn.handleBuf)) return null;
  return { serial: spawn.serial };
}

export function confirmAcpBind(
  candidate: AcpBindCandidate,
  mcpSessionId: string,
): AcpConfirmedOwner | null {
  const state = spawns.get(candidate.serial);
  if (!state || state.ended || current !== state) return null;
  state.bound.add(mcpSessionId);
  return { ownerId: state.ownerId, recordKind: "acp" };
}

export function noteAcpBoundTransportRemoved(mcpSessionId: string): void {
  for (const state of spawns.values()) state.bound.delete(mcpSessionId);
}

export function setAcpSpawnEndedListener(
  listener: ((ownerId: string, boundMcpSessionIds: readonly string[]) => void) | undefined,
): void {
  spawnEndedListener = listener;
}

export function resetAcpHandleBindForTests(): void {
  for (const state of spawns.values()) state.handleBuf.fill(0);
  spawns.clear();
  current = null;
  spawnEndedListener = undefined;
}
