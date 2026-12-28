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

/** The window's zoom, or null where Tandem has no say in it (a browser). */
export function webViewZoom(): number | null {
  return available ? level : null;
}

function readSaved(): number {
  try {
    const raw = localStorage.getItem(ZOOM_STORAGE_KEY);
    return raw === null ? ZOOM_DEFAULT : nearestLevel(Number(raw));
  } catch {
    return ZOOM_DEFAULT; // localStorage unavailable
  }
}

async function apply(next: number): Promise<void> {
  const before = level;
  level = next;
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().setZoom(next);
  } catch (err) {
    console.warn("[tandem] failed to set the zoom:", err);
    // Unless a later change has already moved on.
    if (level === next) level = before;
    return;
  }
  try {
    localStorage.setItem(ZOOM_STORAGE_KEY, String(level));
  } catch {
    // localStorage unavailable: the zoom lasts until the window closes
  }
}

/** A step or a reset. Nothing in a browser, or at the end of the range. */
export function changeWebViewZoom(change: ZoomChange): void {
  if (!available) return;
  const next = changedLevel(level, change);
  if (next !== level) void apply(next);
}

/** Restore the saved zoom and take over its keys and Ctrl+scroll. App's `onMount`; returns the stop. */
export function startWebViewZoom(): () => void {
  if (!isTauriRuntime()) return () => {};
  available = true;
  // Even at 100%: a page that reloads keeps the zoom the window had.
  void apply(readSaved());

  const wheelStep = createWheelSteps();
  const onKeydown = (e: KeyboardEvent) => {
    const change = zoomKey(e);
    if (!change) return;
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
  window.addEventListener("keydown", onKeydown, { capture: true });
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
    window.removeEventListener("keydown", onKeydown, { capture: true });
    window.removeEventListener("wheel", onWheel, { capture: true });
  };
}
