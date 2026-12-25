import path from "node:path";

import {
  type AcpAgentKind,
  isAcpAgentKind,
  type ManagedAgentKind,
} from "../../shared/acp/contract.js";
import { TANDEM_AGENT_LABELS } from "../../shared/ownership-published.js";
import { atomicWriteConfigFile, readBoundedJsonFileSync } from "../integrations/storage.js";
import { resolveAppDataDir } from "../platform.js";
import { setTandemAgentName } from "../sessions/tandem-agent-name.js";
import { acpEnabled, codexAgentEnabled } from "./acp-flag.js";

/**
 * Which agent Tandem runs itself (`<app-data>/managed-agent.json`, ADR-060).
 *
 * Deliberately stored in its own file outside `<app-data>/launcher/` (preserving
 * `#2439`) and completely separate from `chat-answerer.json` (preserving `#2410`).
 * Always `"claude"` while `acpEnabled()` is false (dark guard).
 *
 * A switch is several steps (`agent-switch.ts`), so writing the choice and
 * taking it up are separate here. While `switching` is set neither agent may
 * start: the choice still names the old one, whose child is on its way out.
 */

export const MANAGED_AGENT_FILE_NAME = "managed-agent.json";
const MANAGED_AGENT_VERSION = 1;
const MAX_BYTES = 4096;

interface ManagedAgentFile {
  version: number;
  agent: ManagedAgentKind;
}

const AVAILABLE: Record<AcpAgentKind, () => boolean> = {
  opencode: acpEnabled,
  codex: codexAgentEnabled,
};

let selected: ManagedAgentKind = "claude";
let switching = false;

export function managedAgentPath(baseDir: string = resolveAppDataDir()): string {
  return path.join(baseDir, MANAGED_AGENT_FILE_NAME);
}

/** Whether this build can run it. A choice saved while it could reads as Claude. */
export function isManagedAgentAvailable(agent: unknown): agent is ManagedAgentKind {
  if (agent === "claude") return true;
  return isAcpAgentKind(agent) && AVAILABLE[agent]();
}

function parseManagedAgent(raw: unknown): ManagedAgentKind {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "claude";
  const rec = raw as Record<string, unknown>;
  if (rec.version !== MANAGED_AGENT_VERSION) return "claude";
  return isManagedAgentAvailable(rec.agent) ? rec.agent : "claude";
}

/** Read the choice from disk once at server boot (no-op while dark). */
export function primeManagedAgent(baseDir: string = resolveAppDataDir()): ManagedAgentKind {
  if (!acpEnabled()) return "claude";
  selectManagedAgent(
    parseManagedAgent(readBoundedJsonFileSync(managedAgentPath(baseDir), MAX_BYTES)),
  );
  return selected;
}

/** The chosen agent. Always `"claude"` while dark. */
export function getManagedAgent(): ManagedAgentKind {
  return acpEnabled() ? selected : "claude";
}

/** The chosen agent when it is not Claude. */
export function selectedAcpAgent(): AcpAgentKind | null {
  const agent = getManagedAgent();
  return agent === "claude" ? null : agent;
}

export function isAcpManagedAgentSelected(): boolean {
  return selectedAcpAgent() !== null;
}

/** Write the choice to disk. The running server does not take it up yet. */
export async function saveManagedAgent(
  agent: ManagedAgentKind,
  baseDir: string = resolveAppDataDir(),
): Promise<void> {
  const payload: ManagedAgentFile = { version: MANAGED_AGENT_VERSION, agent };
  await atomicWriteConfigFile(managedAgentPath(baseDir), `${JSON.stringify(payload, null, 2)}\n`);
}

/** Take the choice up in this process. */
export function selectManagedAgent(agent: ManagedAgentKind): void {
  selected = agent;
  setTandemAgentName(TANDEM_AGENT_LABELS[agent]);
}

export function setAgentSwitching(on: boolean): void {
  switching = on;
}

export function isAgentSwitching(): boolean {
  return switching;
}

/** Test-only reset. */
export function resetManagedAgentForTests(): void {
  selectManagedAgent("claude");
  switching = false;
}
