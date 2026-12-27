/**
 * Reactive agent-label accessor (#438; the rule is #1123's agent-labels PR,
 * ADR-039 amendment 2026-11-17 (agent labels)).
 *
 * The label for Claude-side work: work and controls that come through MCP, as
 * opposed to a record a local model wrote (that one carries `agentIdentity` and
 * its byline comes from `agentBylineLabel`).
 *
 * Always "Claude", for `family` and `specific` alike, whatever the Models
 * store holds and whoever answers chat (P10(1), V3, AL-1). A registry entry is
 * no evidence of which client is connected, and a note sent to Claude while
 * chat is local still goes to Claude after the switch back.
 *
 * Same getter-export idiom as `createLayoutModel` (`layout/model.svelte.ts`).
 *
 * IMPORTANT (reactivity contract):
 *  - NEVER destructure the returned object (`const { family } = ...` freezes it).
 *    Always read `agentLabel.family` / `agentLabel.specific`.
 *  - When passing a label into a pure helper (e.g. `getAuthorLabel`), wrap the
 *    call in `$derived` at the call site so it re-runs when the label changes.
 */

import { recipientName } from "../status/tandem-agent.svelte.js";
import { CLAUDE_AGENT_LABEL } from "../utils/agentLabel.js";

export interface AgentLabel {
  /** Brand/family: "Claude". */
  readonly family: string;
  /** Status pill only: "Claude". */
  readonly specific: string;
  /** "Send to …" controls: the agent Tandem runs or the AI connected (`recipientKind`), else `family`. */
  readonly recipient: string;
}

export function createAgentLabel(): AgentLabel {
  return {
    family: CLAUDE_AGENT_LABEL,
    specific: CLAUDE_AGENT_LABEL,
    get recipient() {
      return recipientName(CLAUDE_AGENT_LABEL);
    },
  };
}
