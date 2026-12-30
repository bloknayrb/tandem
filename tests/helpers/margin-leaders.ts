import type { MarginLeaders } from "../../src/client/hooks/useMarginLeaders.svelte.js";

/** A margin column's `leaders` with no line lit and no text measured. */
export const noLeaders: MarginLeaders = {
  id: null,
  hoverCard: () => {},
  focusCard: () => {},
  reachById: new Map(),
  rowEndById: new Map(),
  lineReach: "hover",
};
