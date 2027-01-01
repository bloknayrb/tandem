import { PANEL_WIDTH_KEYS, type PanelSide } from "../../shared/constants.js";
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH } from "../panel-layout.js";

export interface DragResizeState {
  readonly width: number;
  /**
   * True while a POINTER drag is in flight. Bound to a class on `.rail-shell` so the
   * 360ms width transition can be suppressed for the duration — see #1426. Deliberately
   * NOT set by `handleResizeStep` (the keyboard path), which has no release event to
   * clear it against.
   */
  readonly dragging: boolean;
  handleResizeStart: (e: PointerEvent) => void;
  handleResizeCancel: () => void;
  handleResizeStep: (deltaPx: number) => void;
}

/** Every way a press can end. The system can take a finger away without lifting it. */
const END_EVENTS = ["pointerup", "pointercancel", "lostpointercapture"] as const;

/**
 * Svelte 5 per-side drag-to-resize hook.
 *
 * Mount one instance per visible rail. Each instance owns its own width and
 * persists to the corresponding localStorage key on drag-end or keyboard step.
 * Drag is aborted when the panel closes mid-drag (getVisible returns false).
 */
export function createDragResize(opts: {
  side: PanelSide;
  initialWidth: number;
  getVisible: () => boolean;
}): DragResizeState {
  const { side } = opts;
  const storageKey = PANEL_WIDTH_KEYS[side];

  let width = $state(opts.initialWidth);
  // Safe to write from the raw pointer handlers below: `width` already is, and every event
  // that runs them is a UA-queued task, so no Svelte reaction is active when they run (the
  // `state_unsafe_mutation` hazard needs a synchronously-dispatched event, such as a
  // native blur during render, which these are not).
  let dragging = $state(false);
  /** Ends the drag in flight without saving its width. Null when there is none. */
  let release: (() => void) | null = null;
  let startWidth = 0;

  // Abort drag if the panel is hidden while a drag is in progress.
  $effect(() => {
    if (!opts.getVisible()) release?.();
  });

  $effect(() => () => release?.());

  const handleResizeStart = (e: PointerEvent) => {
    // A second finger, or a right or middle button, is not a resize.
    if (!e.isPrimary || e.button !== 0) return;
    // Re-entrant start (a second press whose predecessor's end was never delivered):
    // release the previous drag first, or its listeners stay on `document` with nothing
    // left that can remove them.
    release?.();

    const { pointerId, clientX: startX } = e;
    startWidth = width;

    // Capture keeps the drag alive over the Pages view and outside the window. It throws
    // when the pointer is already gone; the document listeners below then do without it.
    try {
      (e.currentTarget as Element).setPointerCapture(pointerId);
    } catch {
      // Not captured: a drag that stays inside the window still works.
    }

    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    dragging = true;

    const finish = () => {
      release?.();
      persist();
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      // If the button is already up, the terminating event was never delivered: a context
      // menu, an app switch, or a drag over native chrome. Left alone that would strand
      // `dragging` true and kill the rail's open/close ease for the rest of the session
      // (#1426), so finish here rather than wait for an event that is not coming.
      if (ev.buttons === 0) {
        finish();
        return;
      }
      const delta = ev.clientX - startX;
      // Left panel: drag right = wider. Right panel: drag right = narrower.
      const next = side === "left" ? startWidth + delta : startWidth - delta;
      width = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, next));
    };

    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) finish();
    };

    release = () => {
      release = null;
      document.removeEventListener("pointermove", onMove);
      for (const type of END_EVENTS) document.removeEventListener(type, onEnd);
      dragging = false;
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    document.addEventListener("pointermove", onMove);
    for (const type of END_EVENTS) document.addEventListener(type, onEnd);
  };

  /** The press turned out not to be a drag: as if it had never been. */
  const handleResizeCancel = () => {
    if (!release) return;
    release();
    width = startWidth;
  };

  const persist = () => {
    if (!opts.getVisible()) return;
    try {
      localStorage.setItem(storageKey, String(width));
    } catch (err) {
      console.warn(`[tandem] failed to persist ${storageKey}:`, err);
    }
  };

  const handleResizeStep = (deltaPx: number) => {
    width = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, width + deltaPx));
    persist();
  };

  return {
    get width() {
      return width;
    },
    get dragging() {
      return dragging;
    },
    handleResizeStart,
    handleResizeCancel,
    handleResizeStep,
  };
}
