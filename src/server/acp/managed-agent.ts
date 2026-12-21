import path from "node:path";

import type { ManagedAgentKind } from "../../shared/acp/contract.js";
import { atomicWriteConfigFile, readBoundedJsonFileSync } from "../integrations/storage.js";
import { resolveAppDataDir } from "../platform.js";
import { acpEnabled } from "./acp-flag.js";

/**
 * Persisted managed CLI agent selector (`<app-data>/managed-agent.json`, ADR-060).
 *
 * Deliberately stored in its own file outside `<app-data>/launcher/` (preserving
 * `#2439`) and completely separate from `chat-answerer.json` (preserving `#2410`).
 * Always returns `"claude"` when `acpEnabled()` is false (dark guard).
 */

export const MANAGED_AGENT_FILE_NAME = "managed-agent.json";
const MANAGED_AGENT_VERSION = 1;
const MAX_BYTES = 4096;

interface ManagedAgentFile {
  version: number;
  agent: ManagedAgentKind;
}

let cachedAgent: ManagedAgentKind = "claude";
let primed = false;
const listeners = new Set<(agent: ManagedAgentKind) => void>();

export function managedAgentPath(baseDir: string = resolveAppDataDir()): string {
  return path.join(baseDir, MANAGED_AGENT_FILE_NAME);
}

function parseManagedAgent(raw: unknown): ManagedAgentKind {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "claude";
  const rec = raw as Record<string, unknown>;
  if (rec.version !== MANAGED_AGENT_VERSION) return "claude";
  return rec.agent === "opencode" ? "opencode" : "claude";
}

/** Prime the in-memory selector from disk once at server boot (no-op while dark). */
export function primeManagedAgent(baseDir: string = resolveAppDataDir()): ManagedAgentKind {
  if (!acpEnabled()) {
    cachedAgent = "claude";
    primed = false;
    return "claude";
  }
  const parsed = readBoundedJsonFileSync(managedAgentPath(baseDir), MAX_BYTES);
  cachedAgent = parseManagedAgent(parsed);
  primed = true;
  return cachedAgent;
}

/** Current effective managed CLI agent. Always `"claude"` while dark or unprimed. */
export function getManagedAgent(): ManagedAgentKind {
  if (!acpEnabled() || !primed) return "claude";
  return cachedAgent;
}

/** True iff managed OpenCode ACP is currently selected and enabled. */
export function isAcpManagedAgentSelected(): boolean {
  return getManagedAgent() === "opencode";
}

/** Persist and apply a managed agent switch (`"claude"` | `"opencode"`). */
export async function setManagedAgent(
  agent: ManagedAgentKind,
  baseDir: string = resolveAppDataDir(),
): Promise<ManagedAgentKind> {
  if (!acpEnabled()) return "claude";
  const next: ManagedAgentKind = agent === "opencode" ? "opencode" : "claude";
  const payload: ManagedAgentFile = { version: MANAGED_AGENT_VERSION, agent: next };
  await atomicWriteConfigFile(managedAgentPath(baseDir), `${JSON.stringify(payload, null, 2)}\n`);
  const changed = cachedAgent !== next;
  cachedAgent = next;
  primed = true;
  if (changed) {
    for (const cb of listeners) {
      try {
        cb(next);
      } catch (err) {
        console.error("[Tandem][ACP] managed-agent listener failed:", err);
      }
    }
  }
  return next;
}

export function onManagedAgentChanged(cb: (agent: ManagedAgentKind) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Test-only reset. */
export function resetManagedAgentForTests(): void {
  cachedAgent = "claude";
  primed = false;
  listeners.clear();
}
