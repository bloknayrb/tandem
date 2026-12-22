import type { ManagedAgentKind } from "../../shared/acp/contract.js";
import type { AcpPeriod } from "../launcher/acp-hold.js";
import { noteAgentSwitch, replayWaitingWork } from "./agent-seam.js";
import {
  getManagedAgent,
  isAcpManagedAgentSelected,
  isAgentSwitching,
  saveManagedAgent,
  selectManagedAgent,
  setAgentSwitching,
} from "./managed-agent.js";
import type { AcpSupervisor } from "./supervisor.js";

/**
 * Changing which agent Tandem runs (ADR-060).
 *
 * Two agents must never run at once, so the new one starts only after the old
 * one's process is known to be gone. Between the two nobody is present and
 * nothing may start. If the old one will not exit, the choice goes back to it.
 */

export type AgentSwitchResult = { ok: true } | { ok: false; stillRunning: ManagedAgentKind };

type HoldListener = (held: boolean) => Promise<void>;
const holdListeners = new Set<HoldListener>();

/** Whether Claude's launcher must keep Claude down. */
export const claudeHold: AcpPeriod = {
  held: () => isAcpManagedAgentSelected() || isAgentSwitching(),
  subscribe: (cb) => {
    holdListeners.add(cb);
    return () => void holdListeners.delete(cb);
  },
};

async function tellClaude(): Promise<void> {
  const held = claudeHold.held();
  await Promise.all([...holdListeners].map((cb) => cb(held)));
}

export interface AgentSwitchDeps {
  baseDir: string;
  acp: () => AcpSupervisor | null;
  /** Whether Claude's launcher gave up on a process that would not exit. */
  claudeWouldNotStop: () => boolean;
}

let chain: Promise<unknown> = Promise.resolve();

/** One switch at a time, in the order they were asked for. */
export function switchManagedAgent(
  next: ManagedAgentKind,
  deps: AgentSwitchDeps,
): Promise<AgentSwitchResult> {
  const result = chain.then(() => performSwitch(next, deps));
  chain = result.catch(() => {});
  return result;
}

async function stopOutgoing(from: ManagedAgentKind, deps: AgentSwitchDeps): Promise<boolean> {
  if (from === "opencode") return (await deps.acp()?.release()) ?? true;
  await tellClaude();
  return !deps.claudeWouldNotStop();
}

async function performSwitch(
  next: ManagedAgentKind,
  deps: AgentSwitchDeps,
): Promise<AgentSwitchResult> {
  const previous = getManagedAgent();
  if (previous === next) return { ok: true };
  // Before anything is stopped: if this fails, nothing has changed.
  await saveManagedAgent(next, deps.baseDir);
  setAgentSwitching(true);
  noteAgentSwitch();
  let stopped = false;
  try {
    stopped = await stopOutgoing(previous, deps).catch((err: unknown) => {
      console.error("[Tandem][ACP] stopping the old agent for a switch failed:", err);
      return false;
    });
    if (stopped) selectManagedAgent(next);
    else await saveManagedAgent(previous, deps.baseDir);
  } finally {
    setAgentSwitching(false);
    noteAgentSwitch();
  }
  if (!stopped) {
    // Claude's launcher was told to stand down. It hears that this is over, and
    // itself starts nothing while the old process may still be alive.
    if (previous === "claude") await tellClaude();
    return { ok: false, stillRunning: previous };
  }
  if (next === "opencode") {
    deps.acp()?.gateOpened();
  } else {
    await tellClaude();
    // Claude's launcher starts it now only in "auto"; what is waiting counts too.
    replayWaitingWork();
  }
  return { ok: true };
}
