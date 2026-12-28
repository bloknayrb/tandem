/** Which zoom levels the desktop window has, and which keys and scrolls move between them. */

import { ZOOM_DEFAULT } from "../../shared/constants.js";

/** WebView2's own levels from ZOOM_MIN to ZOOM_MAX, every one a scale .pmd page editing was checked at. */
export const ZOOM_LEVELS: readonly number[] = [
  0.5,
  2 / 3,
  0.75,
  0.8,
  0.9,
  1,
  1.1,
  1.25,
  1.5,
  1.75,
  2,
];

export type ZoomChange = "in" | "out" | "reset";

/** The level closest to `zoom`: a version before 1.5 could save one that was never on screen (#2862). */
export function nearestLevel(zoom: number): number {
  if (!(zoom > 0) || !Number.isFinite(zoom)) return ZOOM_DEFAULT;
  return ZOOM_LEVELS.reduce((best, level) =>
    Math.abs(level - zoom) < Math.abs(best - zoom) ? level : best,
  );
}

/** The level after `change`, which is `level` itself at either end. */
export function changedLevel(level: number, change: ZoomChange): number {
  if (change === "reset") return ZOOM_DEFAULT;
  const at = ZOOM_LEVELS.indexOf(nearestLevel(level)) + (change === "in" ? 1 : -1);
  return ZOOM_LEVELS[Math.max(0, Math.min(ZOOM_LEVELS.length - 1, at))];
}

export function zoomLabel(level: number): string {
  return `${Math.round(level * 100)}%`;
}

type ZoomKeyEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing"
>;

/** Digit chords that are something else: tabs (Ctrl+1 to 9) and lists (Ctrl+Shift+7, 8). */
function isOtherDigitChord(e: ZoomKeyEvent): boolean {
  return e.shiftKey ? /^Digit[78]$/.test(e.code) : /^Digit[1-9]$/.test(e.code);
}

/**
 * What a key press asks for. By character, so `+` counts wherever a keyboard has
 * it. Alt is never ours: Ctrl+Alt+0 is Plain text, and AltGr arrives as Ctrl+Alt.
 */
export function zoomKey(e: ZoomKeyEvent): ZoomChange | null {
  if (e.isComposing || e.altKey || !(e.ctrlKey || e.metaKey) || isOtherDigitChord(e)) return null;
  if (e.key === "+" || e.key === "=") return "in";
  if (e.key === "-" || e.key === "_") return "out";
  // The code too: on a French keyboard the unshifted 0 key types "à".
  if (e.key === "0" || (e.code === "Digit0" && !e.shiftKey)) return "reset";
  return null;
}

/** At least this much in one event is a mouse wheel's notch, whatever the zoom does to its size. */
const NOTCH_PX = 30;
/** Smaller movements, a touchpad pinch's, add up to this before they count as a step. */
const PINCH_STEP_PX = 25;
/** A pause this long ends a pinch, and separates the notches of a wheel turned slowly. */
const PAUSE_MS = 200;
/** After a pause this much is a step: a slow notch is about 4 px on a Mac, 22 on a one-line wheel. */
const FIRST_STEP_PX = 3;
/** A fast spin or a touchpad scroll sends one event per frame: not one step each. */
const STEP_GAP_MS = 50;
const LINE_PX = 40;
const PAGE_PX = 800;

type ZoomWheelEvent = Pick<WheelEvent, "deltaY" | "deltaMode" | "timeStamp">;

/** Turns Ctrl+scroll events into steps. Remembers a pinch part way to its next step. */
export function createWheelSteps(): (e: ZoomWheelEvent) => ZoomChange | null {
  let sum = 0;
  let lastAt = Number.NEGATIVE_INFINITY;
  let steppedAt = Number.NEGATIVE_INFINITY;
  return (e) => {
    const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? PAGE_PX : 1;
    const delta = e.deltaY * unit;
    if (delta === 0) return null;
    const paused = e.timeStamp - lastAt > PAUSE_MS;
    if (paused || delta * sum < 0) sum = 0;
    lastAt = e.timeStamp;
    sum += delta;
    const enough = Math.abs(delta) >= (paused ? FIRST_STEP_PX : NOTCH_PX);
    if (!enough && Math.abs(sum) < PINCH_STEP_PX) return null;
    if (e.timeStamp - steppedAt < STEP_GAP_MS) return null;
    sum = 0;
    steppedAt = e.timeStamp;
    return delta < 0 ? "in" : "out";
  };
}
