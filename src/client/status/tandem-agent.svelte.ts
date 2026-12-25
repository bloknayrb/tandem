import type { AcpAgentKind, ManagedAgentKind } from "../../shared/acp/contract";
import { type ClientAttribution, clientAttributionLabel } from "../../shared/client-attribution";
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

let connected = $state.raw<(() => ClientAttribution) | null>(null);

/**
 * Who a comment, or a note sent on, goes to (ADR-060 D1, #2455): the other
 * agent while Tandem runs one, otherwise what the connected sessions call
 * themselves ({@link setConnectedRecipientSource}), otherwise Claude. Never
 * for a byline: a record names who wrote it, whoever is connected now.
 */
export function recipientKind(): ClientAttribution {
  return otherAgent()?.kind ?? connected?.() ?? "claude";
}

/** {@link recipientKind} on a control. `claudeLabel` is the caller's label for Claude. */
export function recipientName(claudeLabel: string): string {
  return clientAttributionLabel(recipientKind()) ?? claudeLabel;
}

/** {@link recipientKind} inside a sentence, where a bare "Assistant" reads wrongly. */
export function recipientInProse(): string {
  return recipientKind() === "other" ? "your assistant" : recipientName("Claude");
}

/** Whether a published holder is the agent Tandem runs, whichever it is. */
export function isTandemAgentKind(kind: string | null | undefined): boolean {
  return Object.values<string | null | undefined>(TANDEM_AGENT_LABELS).includes(kind);
}

/**
 * Who the connected sessions are, as a closure over reactive state, so the
 * labels follow it. Returns the undo, as {@link setOtherAgentSource} does.
 */
export function setConnectedRecipientSource(next: () => ClientAttribution): () => void {
  connected = next;
  return () => {
    if (connected === next) connected = null;
  };
}

/** Returns the undo, which leaves a newer registration alone. */
export function setOtherAgentSource(next: () => OtherAgent | null): () => void {
  source = next;
  return () => {
    if (source === next) source = null;
  };
}
