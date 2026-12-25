import { untrack } from "svelte";

export type RailSide = "left" | "right";

/** For a width transition that never reports its end. */
const ANIM_FALLBACK_MS = 400;

/**
 * Which rail is collapsing right now, so its panel stays painted until the
 * shell's width transition ends. Call once, in a component's setup.
 */
export function createRailCollapse(opts: {
  visible: (side: RailSide) => boolean;
  reduceMotion: () => boolean;
}) {
  const animating = $state({ left: false, right: false });
  const timer: Record<RailSide, ReturnType<typeof setTimeout> | undefined> = {
    left: undefined,
    right: undefined,
  };

  for (const side of ["left", "right"] as const) {
    let wasVisible = untrack(() => opts.visible(side));
    $effect(() => {
      const visible = opts.visible(side);
      // Reading reduceMotion must not make this effect depend on it.
      untrack(() => {
        const collapsing = wasVisible && !visible;
        wasVisible = visible;
        // Under reduced motion the width snaps (no transition, so no
        // transitionend): never set the flag, and the panel drops at once.
        if (!collapsing || opts.reduceMotion()) return;
        animating[side] = true;
        clearTimeout(timer[side]);
        timer[side] = setTimeout(() => {
          animating[side] = false;
        }, ANIM_FALLBACK_MS);
      });
    });
    $effect(() => () => clearTimeout(timer[side]));
  }

  return {
    animating,
    onTransitionEnd(side: RailSide, e: TransitionEvent) {
      // Only the shell's OWN width transition clears the flag: a floating panel
      // bubbles transform/opacity transitionends, and a descendant's width
      // transition would otherwise re-pop the content mid-collapse.
      if (e.propertyName !== "width" || e.target !== e.currentTarget) return;
      animating[side] = false;
      clearTimeout(timer[side]);
    },
  };
}
