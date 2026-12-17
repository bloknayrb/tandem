import type { Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { createCoalescingTick } from "../../utils/coalescing-tick";
import { HIT_TEST_MIN_OPACITY, isHoverPointer, proximityFade, rectDistance } from "../proximity";
import {
  SELECTION_POPUP_FADE_ARM_MS,
  SELECTION_POPUP_FADE_FAR_PX,
  SELECTION_POPUP_FADE_NEAR_PX,
} from "./selection-toolbar";

/**
 * Proximity fade for the selection popup (Bryan 2026-12-15). The popup fades
 * out as the mouse moves away from it and comes back as the mouse returns, so
 * the text under it can be read without dismissing it. Lifetime is unchanged:
 * only opacity and, while fully faded, hit-testing change.
 *
 * What this owns: the pointer tracking and the two values the popup renders,
 * `opacity` (written as `--popup-proximity`) and `ghost` (click-through). What
 * it does not: the other "never faded while in use" rules (composer open, a
 * menu open, high contrast) are CSS in `selection-popup-fade.css`, so they hold
 * whatever this computes. KEYBOARD focus inside the popup is held here, because
 * CSS cannot tell it from mouse focus: `:focus-within` matches a clicked
 * trigger, and Chromium carries `:focus-visible` onto the Display trigger when
 * its menu hands focus back after a mouse pick (both kept a mouse user's popup
 * solid for the rest of its appearance).
 *
 * The popup stays solid until the mouse actually MOVES after an appearance or a
 * selection change, so a keyboard selection made with the mouse parked far away
 * shows a solid popup, and so does the end of a shift+click or shift+arrow
 * extend (those keep the popup mounted, so the mount-time reset alone would
 * leave whatever opacity the last mouse move left).
 *
 * Must be called during component initialisation: it creates two `$effect`s.
 * State is written in DOM listeners, rAFs, a timer and the selection path, and
 * once inside a reaction: the mount effect's synchronous `reset()`. That is
 * safe only because no effect here (nor `opts.el`) reads `opacity` or `ghost`;
 * adding such a read would make the mount effect invalidate itself.
 */
/**
 * Is this selection change someone else's? A y-sync transaction that is not
 * this tab's own undo or redo restores the selection at positions a
 * collaborator's or Claude's edit shifted (the same split as
 * `annotation-auto-dismiss.ts`' `classifyTransactions`).
 */
function isRemoteSelectionChange(tr: Transaction | undefined): boolean {
  const meta = tr?.getMeta(ySyncPluginKey) as
    | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
    | undefined;
  return meta?.isChangeOrigin === true && meta.isUndoRedoOperation !== true;
}

export function createSelectionProximityFade(opts: {
  /** The popup element while it is showing, else `null`. Tracked. */
  el: () => HTMLElement | null;
  /** True while CSS pins the popup solid for long stretches (the composer), to skip the layout read. Tracked: unpinning re-measures. */
  pinned: () => boolean;
  /** Changes whenever the popup is repositioned without resizing. Tracked. */
  position: () => unknown;
}) {
  let opacity = $state(1);
  let ghost = $state(false);
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  // The pointer's last known point. Only known while a popup is mounted (the
  // listener lives with it), so after `reset()` it is null or stale and the
  // next pointermove cannot be told apart from a no-motion one an engine sends
  // after a layout change. `settled` is false until that first event has been
  // taken as the new baseline; only movement AFTER it starts `tracking`.
  let pointer: { x: number; y: number } | null = null;
  let settled = false;
  let tracking = false;
  // Whether the last input was a key rather than a pointer press. Document-level
  // and kept across mounts, like the browser's own focus-visible heuristic. It
  // is read only when focus ARRIVES in the popup (`focusByKey`), so a shortcut
  // pressed while a mouse-placed focus sits inside does not count.
  let keyboardLast = false;
  let selFrom = -1;
  let selTo = -1;
  // The live effect's rAF scheduler, so a resize or reposition can ask for a
  // recompute against the pointer's last known point. Null while unmounted.
  let schedule: (() => void) | null = null;

  function clearArm() {
    clearTimeout(armTimer);
    armTimer = undefined;
  }

  function set(next: number) {
    // Quantized so a resting jitter of a pixel does not flush Svelte every frame.
    const value = Math.round(next * 100) / 100;
    if (value < HIT_TEST_MIN_OPACITY) {
      clearArm();
      ghost = true;
    } else if (ghost && armTimer === undefined) {
      // Coming back from fully faded: stay click-through for one fade-in, so a
      // fast flick-and-click aimed at the text that was visible reaches the text
      // instead of an invisible control (they all act on mousedown).
      armTimer = setTimeout(() => {
        armTimer = undefined;
        ghost = false;
      }, SELECTION_POPUP_FADE_ARM_MS);
    }
    opacity = value;
  }

  function reset() {
    clearArm();
    settled = false;
    tracking = false;
    opacity = 1;
    ghost = false;
  }
  // The selection path runs inside Tiptap's `selectionUpdate`, where a
  // synchronous `$state` write is forbidden (src/client/CLAUDE.md), so a reset
  // asked for there lands on the next microtask.
  const resetSoon = createCoalescingTick(reset);

  $effect(() => {
    const el = opts.el();
    if (!el) return;
    // A fresh mount starts solid. Done here rather than in the teardown so a
    // future leaving transition on the popup's `{#if}` would not snap a faded
    // popup back to opaque on its way out.
    reset();
    let frame = 0;
    let focusByKey = false;
    const keyboardHeld = () => focusByKey && el.contains(document.activeElement);
    // A menu the popup owns overflows its box, so distance from the box alone
    // would fade (and ghost) the popup while the mouse is on the menu's lower
    // items, and it would snap invisible the moment an item is picked.
    const menuOpen = () => el.querySelector('[aria-expanded="true"]') !== null;
    const hold = () => {
      clearArm();
      opacity = 1;
      ghost = false;
    };
    const recompute = () => {
      frame = 0;
      if (keyboardHeld() || menuOpen()) return hold();
      if (!tracking || !pointer || opts.pinned()) return;
      const distance = rectDistance(pointer.x, pointer.y, el.getBoundingClientRect());
      set(proximityFade(distance, SELECTION_POPUP_FADE_NEAR_PX, SELECTION_POPUP_FADE_FAR_PX));
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!isHoverPointer(e.pointerType)) return;
      // Engines can send a pointermove with no motion after layout changes under
      // a still cursor. Only real movement starts or updates the fade, or a
      // keyboard user's popup could vanish with nobody touching the mouse.
      if (settled && e.clientX === pointer?.x && e.clientY === pointer?.y) return;
      pointer = { x: e.clientX, y: e.clientY };
      if (!settled) {
        settled = true;
        return;
      }
      tracking = true;
      schedule?.();
    };
    schedule = () => {
      if (!frame) frame = requestAnimationFrame(recompute);
    };
    const onKeyDown = () => {
      keyboardLast = true;
    };
    const onPointerDown = () => {
      keyboardLast = false;
    };
    // Focus arriving by keyboard holds the popup solid at once, with no pointer
    // movement needed; focus leaving re-measures against the last pointer.
    const onFocusIn = () => {
      focusByKey = keyboardLast;
      if (keyboardHeld()) hold();
    };
    const onFocusOut = () => schedule?.();
    // Capture phase, so a descendant's stopPropagation cannot freeze the fade.
    const listen = { capture: true, passive: true };
    document.addEventListener("pointermove", onPointerMove, listen);
    document.addEventListener("keydown", onKeyDown, listen);
    document.addEventListener("pointerdown", onPointerDown, listen);
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
    return () => {
      cancelAnimationFrame(frame);
      clearArm();
      schedule = null;
      document.removeEventListener("pointermove", onPointerMove, listen);
      document.removeEventListener("keydown", onKeyDown, listen);
      document.removeEventListener("pointerdown", onPointerDown, listen);
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", onFocusOut);
    };
  });

  // A reposition (viewport resize, selection extend) moves the popup without
  // resizing it, and closing the composer ends a stretch in which recompute
  // skipped, so the values it left behind are re-measured either way.
  $effect(() => {
    opts.position();
    opts.pinned();
    schedule?.();
  });

  return {
    get opacity() {
      return opacity;
    },
    get ghost() {
      return ghost;
    },
    /**
     * Report the editor selection. A changed non-empty selection the USER made
     * counts as a fresh appearance. A change carried by `tr` that a
     * collaborator's or Claude's edit caused (`isRemoteSelectionChange`) is not
     * the user acting, so a popup they faded out stays faded rather than
     * popping back over their reading.
     */
    noteSelection(from: number, to: number, tr?: Transaction) {
      if (from === to) {
        selFrom = -1;
        selTo = -1;
      } else if (from !== selFrom || to !== selTo) {
        selFrom = from;
        selTo = to;
        if (!isRemoteSelectionChange(tr)) resetSoon();
      }
    },
    /** The popup resized under a still pointer (entrance unroll, morph): re-measure. */
    remeasure() {
      schedule?.();
    },
  };
}
