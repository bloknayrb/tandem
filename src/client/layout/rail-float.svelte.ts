/**
 * The hover-float lifecycle of the two side rails. Moved out of `App.svelte`
 * unchanged (tech-debt plan step D3, step 3); `RailShell.svelte` draws what
 * these flags say, and `rail-collapse.svelte.ts` owns the separate collapse
 * animation.
 */

import { untrack } from "svelte";
import { motionOff } from "../panels/cardMotion";
import type { RailSide } from "./rail-collapse.svelte";

interface RailFloatDeps {
  /** Is the rail pinned open (in flow), not merely floated over the editor. */
  visible: (side: RailSide) => boolean;
  /** The "reveal on hover" setting. */
  hoverReveal: () => boolean;
  /** The in-app reduce-motion setting; the OS query is OR-ed in by `motionOff`. */
  reduceMotion: () => boolean;
  /** A themed context menu is open: it holds a float that still belongs to it. */
  menuOpen: () => boolean;
  /** The app-global reveal (chat or annotations), drawn only in the RIGHT shell. */
  revealOpen: () => boolean;
}

// ── Rail motion (#798) + hover-reveal floating mode ───────────────────────
// Two independent behaviours layered on the always-mounted dual-layer shells:
//   1. A width/box-shadow transition on collapse/expand. `display:none` can't
//      transition, so on COLLAPSE we keep `.rail-full` displayed via a per-side
//      `animating` flag until the width transition ends, then drop it — at rest
//      the display:none guarantee (scroll-pop kill + Tab-order drop) holds.
//      (That half is `rail-collapse.svelte.ts`.)
//   2. Hover a CLOSED, non-pinned rail to float its full panel OVER the editor
//      (the 14px collapsed shell stays in flow, so the editor never reflows).
//      Click the edge/peek zone while floating to PIN (toggle*Panel). Float is
//      transient: it auto-hides when neither the pointer nor focus is inside.
// Per-side hover-float lifecycle is a small state machine: idle → floating
// (`floating`) → closing (`closing`) → idle, the two phases mutually
// exclusive. `pinSnap` is an orthogonal one-frame modifier (the float→pin
// exit), not a lifecycle phase. Kept as separate booleans because each maps 1:1
// to a CSS class; promote to an explicit enum if a fourth phase ever lands.

/** Call once, in a component's setup: it creates two effects. */
export function createRailFloat(deps: RailFloatDeps) {
  const floating = $state({ left: false, right: false });
  // Set for ONE frame when a hover-float is pinned: the floated panel is already
  // painted at full width over the editor, so the shell must snap to that width
  // (transition suppressed) instead of replaying the 14→full open from collapsed,
  // which would flash the panel away and regrow it. Cleared on the next rAF so
  // later collapses still animate.
  const pinSnap = $state({ left: false, right: false });
  // True while a hover-float is sliding BACK out to the minimized sliver. The
  // panel stays mounted+painted (display:flex, positioned over the editor) and
  // plays the reverse slide; a timer drops the flag once it's tucked away, at
  // which point `.rail-full` reverts to display:none. Without this the panel just
  // vanishes on mouseout instead of retreating into the edge.
  const closing = $state({ left: false, right: false });

  // Plain (non-$state) refs: hover/animation timer handles + pointer/focus
  // presence. Never rendered, so $state would only churn reactivity. Each
  // handler clears its own side's timer before scheduling a new one; a single
  // unmount-only $effect (below) clears them on teardown.
  const HOVER_ENTER_MS = 120;
  const HOVER_LEAVE_MS = 180;
  // Duration of the float-out slide; must match the slide-out keyframe duration in
  // CSS so the `float-closing` flag drops exactly as the panel finishes tucking
  // away (the keyframe's `forwards` fill holds it off-screen until then).
  const FLOAT_CLOSE_MS = 300;
  // The retreat path checks reduced motion (via `motionOff`, which OR-s the in-app
  // setting with the OS query): the slide-in can ignore it (under `animation: none`
  // the panel just appears, the correct reduced behaviour), but the closing phase
  // holds the panel for FLOAT_CLOSE_MS, so without this gate an OS-reduce user (app
  // setting off) would see it linger then vanish instead of dropping instantly.
  // Mirrors the CSS `@media (prefers-reduced-motion)` guard.
  const hoverTimer: Record<RailSide, ReturnType<typeof setTimeout> | undefined> = {
    left: undefined,
    right: undefined,
  };
  const closeTimer: Record<RailSide, ReturnType<typeof setTimeout> | undefined> = {
    left: undefined,
    right: undefined,
  };
  const pointerInside: Record<RailSide, boolean> = { left: false, right: false };
  const focusInside: Record<RailSide, boolean> = { left: false, right: false };

  // Pinning a floated rail: snap the shell to the float's width (no 14→full open
  // replay) for the single commit frame, then restore the transition next frame.
  // No-op when the rail isn't floating (a plain collapse/expand keeps its motion).
  function pinFromFloat(side: RailSide) {
    if (!floating[side]) return;
    pinSnap[side] = true;
    requestAnimationFrame(() => {
      pinSnap[side] = false;
    });
  }

  // Abandon an in-flight retreat: drop the flag AND kill the timer that would
  // otherwise drop it later (a live timer is harmless where the flag is already
  // false, but leaving it armed means a second retreat's `clearTimeout` is the
  // only thing standing between this side and a stale flag drop mid-slide).
  // Callers are the ways a retreat is called off: re-entering the shell, the left
  // rail opening (the takeover effect below), and a reveal opening over the right
  // one (#2014: the chat reveal and the annotations reveal, both from App.svelte).
  function cancelFloatClose(side: RailSide) {
    clearTimeout(closeTimer[side]);
    closing[side] = false;
  }

  /** Escape on the reveal: the pointer resting on it would hold it open as a hover float. */
  function dropRightFloat() {
    clearTimeout(hoverTimer.right);
    floating.right = false;
  }

  function onRailShellEnter(side: RailSide) {
    pointerInside[side] = true;
    if (deps.visible(side) || !deps.hoverReveal()) return;
    clearTimeout(hoverTimer[side]);
    // Re-entered while the panel is sliding back out: cancel the retreat and snap
    // straight back to floating. The panel is still on screen, so skip the enter
    // delay (a delay here would let it finish collapsing and flash away first).
    if (closing[side]) {
      cancelFloatClose(side);
      floating[side] = true;
      return;
    }
    hoverTimer[side] = setTimeout(() => {
      floating[side] = true;
    }, HOVER_ENTER_MS);
  }

  function maybeHideFloat(side: RailSide) {
    // Float stays open while EITHER the pointer or focus is inside the shell.
    if (pointerInside[side] || focusInside[side] || deps.menuOpen()) return;
    if (!floating[side]) return;
    floating[side] = false;
    // No retreat slide when the rail is pinned (still visible via its non-collapsed
    // state — there's nothing to retreat) or under reduced motion: drop straight to
    // the minimized sliver. Only a collapsed hover-float slides back into the edge.
    // An open chat reveal is the same kind of condition as the pinned arm: the
    // reveal owns the float chrome and is already painted over the editor, so there
    // is nothing to slide back into the edge. Without it, `.floating` (set via
    // railContent.revealOpen on the right shell) and `.float-closing` are
    // co-present and the closing keyframe's `forwards` fill holds the revealed
    // panel off-screen for FLOAT_CLOSE_MS. The `side === "right"` guard is
    // required, not defensive: revealOpen is a single app-global chat reveal
    // rendered only in the right shell, so an unguarded term would stop a
    // left-rail retreat from animating whenever chat is revealed on the right.
    if (
      deps.visible(side) ||
      (side === "right" && deps.revealOpen()) ||
      motionOff(deps.reduceMotion())
    ) {
      closing[side] = false;
      return;
    }
    // Hand off to the closing phase: keep the panel mounted and let it slide back
    // into the edge, then drop the flag so `.rail-full` returns to display:none.
    closing[side] = true;
    clearTimeout(closeTimer[side]);
    closeTimer[side] = setTimeout(() => {
      closing[side] = false;
    }, FLOAT_CLOSE_MS);
  }

  function onRailShellLeave(side: RailSide) {
    pointerInside[side] = false;
    clearTimeout(hoverTimer[side]);
    hoverTimer[side] = setTimeout(() => maybeHideFloat(side), HOVER_LEAVE_MS);
  }

  // A card's menu (#1370) takes the pointer and focus out of a hover-float that
  // still belongs to it. Once it closes, judge the float as if the pointer had
  // just left: Reply… needs that moment to focus its box inside the panel.
  function onThemedMenuClosed() {
    for (const side of ["left", "right"] as const) if (!pointerInside[side]) onRailShellLeave(side);
  }

  function onRailShellFocusIn(side: RailSide) {
    focusInside[side] = true;
  }

  // Closes the focus-sticky hole: if focus leaves the shell entirely (e.g. the
  // outline `jumpTo` moves focus into the editor) the mouseleave timer may never
  // re-fire, so hide here instead — unless the pointer is still hovering.
  function onRailShellFocusOut(side: RailSide, e: FocusEvent) {
    const shell = e.currentTarget as HTMLElement;
    const next = e.relatedTarget as Node | null;
    if (next && shell.contains(next)) return; // focus moved within the shell
    focusInside[side] = false;
    maybeHideFloat(side);
  }

  // A rail that opens takes over from its float.
  let leftWasVisible = untrack(() => deps.visible("left"));
  $effect(() => {
    const visible = deps.visible("left");
    untrack(() => {
      if (visible && !leftWasVisible) {
        clearTimeout(hoverTimer.left);
        cancelFloatClose("left");
        floating.left = false;
      }
      leftWasVisible = visible;
    });
  });

  $effect(() => {
    // Unmount-only cleanup (no deps): clear every outstanding timer.
    return () => {
      clearTimeout(hoverTimer.left);
      clearTimeout(hoverTimer.right);
      clearTimeout(closeTimer.left);
      clearTimeout(closeTimer.right);
    };
  });

  return {
    /** A hover-float is showing. The reveal is NOT folded in: the right shell ORs it in itself. */
    floating,
    closing,
    pinSnap,
    enter: onRailShellEnter,
    leave: onRailShellLeave,
    focusIn: onRailShellFocusIn,
    focusOut: onRailShellFocusOut,
    menuClosed: onThemedMenuClosed,
    cancelClose: cancelFloatClose,
    dropRight: dropRightFloat,
    /** A toggle is about to pin or collapse this rail: snap if it was floated, then end the float. */
    pinFrom(side: RailSide) {
      // A click within the enter delay: the reveal it had started must not follow.
      clearTimeout(hoverTimer[side]);
      pinFromFloat(side);
      floating[side] = false;
    },
  };
}
