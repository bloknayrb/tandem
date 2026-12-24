import type { AcpStartMode } from "../../shared/acp/contract.js";
import type { AiRefusal } from "../license/ai-refusal.js";

/**
 * Whether the managed agent may run at all (ADR-060).
 *
 * Asked at every start and again right before every prompt, always live. Each
 * reason that can go away has an event that calls the supervisor's
 * `gateOpened`, so work that waited behind it is picked up without anybody
 * touching anything.
 */

export type AcpGate =
  | "feature-off"
  | "shutting-down"
  | "not-selected"
  | "launcher-disabled"
  | "ownership-off"
  | "read-only"
  | "deferred"
  | "walkthrough"
  | "local-model"
  | "unlicensed";

export interface AcpGateDeps {
  featureOn(): boolean;
  shuttingDown(): boolean;
  /** Chosen, and no switch under way. */
  selected(): boolean;
  /** `TANDEM_DISABLE_LAUNCHER`. */
  launcherDisabled(): boolean;
  ownershipOn(): boolean;
  storeReadOnly(): boolean;
  /** A hidden start at login, until the user opens the window. */
  deferred(): boolean;
  walkthroughPending(): boolean;
  localModelAnswers(): boolean;
  refusal(): AiRefusal | null;
}

/** Why the agent may not run now, or null when it may. */
export function closedGate(deps: AcpGateDeps): AcpGate | null {
  const gates: Array<[AcpGate, () => boolean]> = [
    ["feature-off", () => !deps.featureOn()],
    ["shutting-down", deps.shuttingDown],
    ["not-selected", () => !deps.selected()],
    ["launcher-disabled", deps.launcherDisabled],
    ["ownership-off", () => !deps.ownershipOn()],
    ["read-only", deps.storeReadOnly],
    ["deferred", deps.deferred],
    ["walkthrough", deps.walkthroughPending],
    ["local-model", deps.localModelAnswers],
    ["unlicensed", () => deps.refusal() !== null],
  ];
  return gates.find(([, closed]) => closed())?.[0] ?? null;
}

/** The start mode decides only starts nobody asked for by name. */
export function startsUnasked(mode: AcpStartMode): boolean {
  return mode === "auto";
}
