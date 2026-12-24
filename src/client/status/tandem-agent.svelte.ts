import type { TandemAgentName } from "../../shared/ownership-published";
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

/** Reactive: read it where the words are rendered, not at module scope. */
export function tandemAgentName(): TandemAgentName {
  return otherAgent() === null ? "Tandem's Claude" : "OpenCode";
}

/**
 * Who a comment, or a note sent on, goes to (ADR-060 D1): OpenCode while Tandem
 * runs it, otherwise the label the caller has for Claude. Never for a byline: a
 * record names who wrote it, whichever agent is chosen now.
 */
export function recipientName(claudeLabel: string): string {
  return otherAgent() === null ? claudeLabel : "OpenCode";
}

/** Whether a published holder is the agent Tandem runs, whichever it is. */
export function isTandemAgentKind(kind: string | null | undefined): boolean {
  return kind === "Tandem's Claude" || kind === "OpenCode";
}

/** Returns the undo, which leaves a newer registration alone. */
export function setOtherAgentSource(next: () => OtherAgent | null): () => void {
  source = next;
  return () => {
    if (source === next) source = null;
  };
}
