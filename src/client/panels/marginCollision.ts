/**
 * Margin-bubble collision avoidance — pure helper extracted from
 * `MarginColumn.svelte` so the sweep is independently unit-testable.
 *
 * Each bubble has a raw `top` (from `useMarginPositions`, derived from
 * `coordsAtPos`) and a measured `height` (from `bind:clientHeight`). When two
 * bubbles would overlap, the lower one is pushed down so it sits `gap` pixels
 * below the previous bubble's bottom edge. Bubbles whose height is unknown
 * (not yet measured) are skipped from the sweep — their natural top wins.
 *
 * The returned map is a NEW object; callers can safely treat it as the source
 * of truth for a `$derived` layer without writing into the same `$state` that
 * `useMarginPositions` exposes (which would create the effect-depth hazard
 * documented in `feedback_svelte_effect_depth_guard`).
 */
export interface CollisionInput {
  id: string;
  top: number;
  height: number | undefined;
}

export interface CollisionOptions {
  /** Vertical pixels between two stacked bubbles. */
  gap?: number;
}

/**
 * Vertical pixels between two stacked bubbles. Exported so `marginPressure`'s
 * simulated sweep uses the same spacing as the real one — a duplicated literal
 * would let the two passes disagree about whether a stack fits.
 */
export const DEFAULT_GAP = 6;

/**
 * Sort by raw `top` ascending, then walk and push each subsequent bubble down
 * to clear the previous bubble's bottom. Bubbles with unknown height are
 * still emitted at their natural `top` (they just don't participate as
 * push-sources, since we don't know their bottom edge).
 *
 * Dots (the `stub` band) do not come through here; see `spreadPips`.
 *
 * Stable ordering for equal tops: input order is preserved by tagging the
 * original index pre-sort.
 */
export function resolveCollisions(
  bubbles: readonly CollisionInput[],
  options: CollisionOptions = {},
): Map<string, number> {
  const gap = options.gap ?? DEFAULT_GAP;
  const adjusted = new Map<string, number>();
  if (bubbles.length === 0) return adjusted;

  // Tag with original index to break ties stably.
  const ordered = bubbles
    .map((b, idx) => ({ ...b, idx }))
    .sort((a, b) => a.top - b.top || a.idx - b.idx);

  let cursor = Number.NEGATIVE_INFINITY;
  for (const b of ordered) {
    if (!Number.isFinite(b.top)) continue;
    const next = Math.max(b.top, cursor);
    adjusted.set(b.id, next);
    if (typeof b.height === "number" && Number.isFinite(b.height) && b.height > 0) {
      cursor = next + b.height + gap;
    }
    // If height unknown, do NOT advance the cursor — the next bubble's natural
    // top is still our best guess. Once measurement lands the next frame will
    // recompute and converge.
  }

  return adjusted;
}

/** Height of a dot, and the space kept between two (#928: each is a button). */
export const PIP_HEIGHT_PX = 22;
export const PIP_GAP_PX = 2;

/**
 * Tops for the narrow-window dots, so that none covers another. Dots whose
 * lines are too close share the shift: the run is centred on the lines it
 * belongs to rather than pushed down from the first, which keeps each dot as
 * near its own line as it can be. Never above the top of the column.
 *
 * This is pool-adjacent-violators: runs merge until no two overlap. Ties keep
 * input order, as in `resolveCollisions`.
 */
export function spreadPips(
  pips: readonly { id: string; top: number }[],
  { height = PIP_HEIGHT_PX, gap = PIP_GAP_PX }: { height?: number; gap?: number } = {},
): Map<string, number> {
  const step = height + gap;
  interface Run {
    ids: string[];
    /** Sum over the run of where its first dot would have to be for each to sit on its line. */
    sum: number;
  }
  const start = (run: Run) => Math.max(0, run.sum / run.ids.length);
  const runs: Run[] = [];
  const ordered = pips.filter((p) => Number.isFinite(p.top)).sort((a, b) => a.top - b.top);
  for (const pip of ordered) {
    let run: Run = { ids: [pip.id], sum: pip.top };
    let before = runs.at(-1);
    while (before && start(before) + before.ids.length * step > start(run)) {
      runs.pop();
      const count = before.ids.length;
      run = {
        ids: [...before.ids, ...run.ids],
        sum: before.sum + run.sum - run.ids.length * count * step,
      };
      before = runs.at(-1);
    }
    runs.push(run);
  }
  return new Map(runs.flatMap((run) => run.ids.map((id, i) => [id, start(run) + i * step])));
}

/**
 * Remove entries whose id is no longer in `keep`. Pure helper extracted so the
 * prune step is independently unit-testable without dragging Svelte's scheduler
 * into vitest.
 *
 * Structurally typed over `{ keys(); delete() }` so one implementation serves
 * both `Map<string, number>` (measured heights) and `Set<string>` (pinned ids) —
 * the collect-then-delete two-pass shape and the return-a-count-so-the-caller-
 * can-guard contract are the parts worth having in exactly one place. Never
 * delete during iteration.
 *
 * Deliberately does NOT know *which* id set to prune against: that choice
 * differs per caller and is the interesting part, so it stays documented at the
 * call site. See `MarginColumn.svelte` — heights prune against `placeable`,
 * pins against `annotations`.
 */
export function pruneMissing(
  collection: { keys(): Iterable<string>; delete(key: string): boolean },
  keep: ReadonlySet<string>,
): number {
  const toDelete: string[] = [];
  for (const key of collection.keys()) {
    if (!keep.has(key)) toDelete.push(key);
  }
  for (const key of toDelete) collection.delete(key);
  return toDelete.length;
}
