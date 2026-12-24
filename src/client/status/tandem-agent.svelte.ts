import {
  ACP_AGENT_NAMES,
  type AcpAgentKind,
  type ManagedAgentKind,
} from "../../shared/acp/contract";
import { TANDEM_AGENT_LABELS, type TandemAgentName } from "../../shared/ownership-published";
import type { AcpStatusBadgeView } from "./acp-status-view";

/**
 * Which agent Tandem runs for this window (ADR-060), for the surfaces that
 * name it or start it.
 *
 * Tandem runs one agent at a time and it answers as one owner record, so
 * "Tandem's Claude" in a label, and Start and Turn off beside it, have to
 * follow the choice. {@link createAcpAppBridge} says when another agent is
 * chosen; until then, and always while `ACP_ENABLED` is off, everything here
 * reads as Tandem's Claude.
 */
export interface OtherAgent {
  readonly kind: AcpAgentKind;
  readonly view: AcpStatusBadgeView | null;
  start(): void;
  turnOff(): void;
}

let source = $state.raw<(() => OtherAgent | null) | null>(null);

/** The agent other than Claude that Tandem runs, or null. Reactive. */
export function otherAgent(): OtherAgent | null {
  return source?.() ?? null;
}

/** A fact about Tandem's Claude, which says nothing while another agent runs. */
export function unlessOtherAgent<T>(claudeFact: T): T | null {
  return otherAgent() === null ? claudeFact : null;
}

/** The agent Tandem runs, Claude included. Reactive. */
export function managedAgentKind(): ManagedAgentKind {
  return otherAgent()?.kind ?? "claude";
}

/** Reactive: read it where the words are rendered, not at module scope. */
export function tandemAgentName(): TandemAgentName {
  return TANDEM_AGENT_LABELS[managedAgentKind()];
}

/**
 * Who a comment, or a note sent on, goes to (ADR-060 D1): the other agent
 * while Tandem runs one, otherwise the label the caller has for Claude. Never for a byline: a
 * record names who wrote it, whichever agent is chosen now.
 */
export function recipientName(claudeLabel: string): string {
  const other = otherAgent();
  return other === null ? claudeLabel : ACP_AGENT_NAMES[other.kind];
}

/** Whether a published holder is the agent Tandem runs, whichever it is. */
export function isTandemAgentKind(kind: string | null | undefined): boolean {
  return Object.values<string | null | undefined>(TANDEM_AGENT_LABELS).includes(kind);
}

/** Returns the undo, which leaves a newer registration alone. */
export function setOtherAgentSource(next: () => OtherAgent | null): () => void {
  source = next;
  return () => {
    if (source === next) source = null;
  };
}
