/**
 * What the agent Tandem runs itself is called (ADR-060).
 *
 * Tandem runs one agent at a time, and whichever it is answers as the `tandem`
 * owner record. So that record's name is a property of the choice, not of the
 * record. `acp/managed-agent.ts` sets it with the choice; a leaf module, so
 * ownership and the sentences it writes need not import the agent code.
 */

import type { TandemAgentName } from "../../shared/ownership-published.js";

let name: TandemAgentName = "Tandem's Claude";

export function setTandemAgentName(next: TandemAgentName): void {
  name = next;
}

export function tandemAgentName(): TandemAgentName {
  return name;
}
