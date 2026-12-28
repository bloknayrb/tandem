/**
 * The desktop window's zoom (#2862). Tandem sets it itself: with
 * `zoomHotkeysEnabled` on, WebView2 and Tauri's own script each keep a zoom
 * Tandem can neither read nor save. In a browser, zoom is the browser's.
 */

import { ZOOM_DEFAULT, ZOOM_STORAGE_KEY } from "../../shared/constants.js";
import { registerActions } from "../actions/registry.svelte.js";
import { isTauriRuntime } from "../tauri/runtime.js";
import {
  changedLevel,
  createWheelSteps,
  nearestLevel,
  type ZoomChange,
  zoomKey,
} from "./zoom-steps.js";

let level = $state(ZOOM_DEFAULT);
let available = $state(false);
let changed = $state(false);

/** The window's zoom, or null where Tandem has no say in it (a browser). */
export function webViewZoom(): number | null {
  return available ? level : null;
}

/** The user has changed the zoom since the window opened. */
export function webViewZoomChanged(): boolean {
  return changed;
}

function readSaved(): number {
  try {
    const raw = localStorage.getItem(ZOOM_STORAGE_KEY);
    return nearestLevel(Number(raw));
  } catch {
    return ZOOM_DEFAULT; // localStorage unavailable
  }
}

/** What the window was last told, or null before the first time. */
let onScreen: number | null = null;
let sending = false;
let resend = false;

/** One call at a time: they can finish out of order, and the older level would stay on screen. */
async function send(): Promise<void> {
  if (sending) return;
  sending = true;
  while (resend || onScreen !== level) {
    resend = false;
    const next = level;
    try {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      await getCurrentWebview().setZoom(next);
      onScreen = next;
    } catch (err) {
      console.warn("[tandem] failed to set the zoom:", err);
      if (level !== next) continue; // a later change: try that one
      level = onScreen ?? ZOOM_DEFAULT;
      break;
    }
    try {
      localStorage.setItem(ZOOM_STORAGE_KEY, String(next));
    } catch {
      // localStorage unavailable: the zoom lasts until the window closes
    }
  }
  sending = false;
}

/** A step or a reset. Nothing in a browser, or at the end of the range. */
export function changeWebViewZoom(change: ZoomChange): void {
  if (!available) return;
  changed = true;
  level = changedLevel(level, change);
  // Even at 100%: Reset is the way out if the window ever disagrees.
  if (change === "reset") resend = true;
  void send();
}

/**
 * Restore the saved zoom and take over its keys and Ctrl+scroll. App's `onMount`;
 * returns the stop. `isShortcut` says whether a key press is a shortcut the user
 * chose: that wins, because a version before 1.5 let them choose what is a zoom
 * key on their keyboard (`Ctrl+Shift+0` types `=` on a German one).
 */
export function startWebViewZoom(isShortcut: (e: KeyboardEvent) => boolean): () => void {
  if (!isTauriRuntime()) return () => {};
  available = true;
  changed = false;
  // Even at 100%: a page that reloads keeps the zoom the window had.
  onScreen = null;
  level = readSaved();
  void send();

  const wheelStep = createWheelSteps();
  const onKeydown = (e: KeyboardEvent) => {
    const change = zoomKey(e);
    if (!change || isShortcut(e)) return;
    e.preventDefault();
    e.stopPropagation();
    changeWebViewZoom(change);
  };
  const onWheel = (e: WheelEvent) => {
    if (!e.ctrlKey) return;
    // The document must not scroll as well.
    e.preventDefault();
    e.stopPropagation();
    const change = wheelStep(e);
    if (change) changeWebViewZoom(change);
  };
  // On the document, so recording a shortcut (a capture listener on the window) comes first.
  document.addEventListener("keydown", onKeydown, { capture: true });
  window.addEventListener("wheel", onWheel, { capture: true, passive: false });
  const palette = registerActions(
    [
      {
        id: "reset-zoom",
        label: "Reset zoom to 100%",
        group: "view",
        shortcut: "Ctrl+0",
        run: () => changeWebViewZoom("reset"),
      },
    ],
    { replace: true },
  );
  return () => {
    available = false;
    palette.dispose();
    document.removeEventListener("keydown", onKeydown, { capture: true });
    window.removeEventListener("wheel", onWheel, { capture: true });
  };
}
