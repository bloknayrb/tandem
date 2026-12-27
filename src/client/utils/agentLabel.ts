/**
 * Agent display labels (#438; the rule changed by #1123's agent-labels PR,
 * ADR-039 amendment 2026-11-17 (agent labels)).
 *
 * Work that came through MCP reads "Claude" whatever the Models registry
 * holds and whoever answers chat (P10(1), V3, and Label decisions L1 and L4 of
 * 2026-11-17). That rule lives in `createAgentLabel`
 * (`hooks/useAgentLabel.svelte.ts`) and in `annotation.ts`'s
 * `readAgentFamilyLabel`. A local model's name appears only on a record it
 * wrote, read from the record's `agentIdentity` (`agentBylineLabel` below).
 *
 * Pure + framework-free so it can be unit-tested directly.
 */

import { clientAttributionLabel } from "../../shared/client-attribution.js";
import type { AgentIdentity, ClientAttribution } from "../../shared/types.js";
import type { ModelRegistryEntry } from "../hooks/useTandemSettings.js";

/**
 * The Models store's synchronous snapshot (`getModelsSnapshot()`, read by
 * tests only), server-authoritative since M2. `readonly` because the store hands out its
 * live `$state` array.
 */
export interface AgentLabelSource {
  models: readonly ModelRegistryEntry[];
  defaultModelId: string | null;
}

/** What Claude-side work reads while local models are on (P10(1), V3). */
export const CLAUDE_AGENT_LABEL = "Claude";

/**
 * A local-model record whose `agentIdentity` has no usable name (AL-7): an
 * empty `displayName`, or none at all. The same text the registry uses for a
 * local provider's family.
 */
export const LOCAL_MODEL_LABEL = "Local model";

/**
 * The comment filter's agent chip and its summary while local models are on
 * (Label decision L3 of 2026-11-17, AL-3): one chip for comments from any AI.
 */
export const AI_FILTER_LABEL = "AI";

/**
 * Byline for an agent-authored row: the record's own stamped name when it
 * carries an `agentIdentity` (only the local-model collaborator writes one),
 * "Local model" when that identity has no usable name — empty, missing or not
 * a string reach here as falsy or as a non-string (AL-7) — else `family` — the
 * label for Claude-side work.
 *
 * `||`, not `??`, on the name (an empty string must not render as an empty
 * byline), and the identity test first (a Claude-side row must never read
 * "Local model").
 */
export function agentBylineLabel(
  identity: AgentIdentity | undefined,
  family: string,
  clientAttribution?: ClientAttribution,
): string {
  if (identity) {
    return typeof identity.displayName === "string" && identity.displayName
      ? identity.displayName
      : LOCAL_MODEL_LABEL;
  }
  return clientAttributionLabel(clientAttribution) ?? family;
}
