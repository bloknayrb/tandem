/**
 * The Console theme's scale at the document's right edge: where things go on it,
 * and how wide it is. `ConsoleScale.svelte` draws it; the block for the part on
 * screen is the scroll pill's own thumb.
 */
import { createSubscriber } from "svelte/reactivity";

const ATTR = "data-console-scale";
/** For its ticks, section numbers, and the marker's arm. The CSS adds the same to the padding. */
export const FULL_SCALE_PX = 60;
/** Below this the text would pay for the numbers, so only the lane shows, in the padding. */
export const FULL_SCALE_MIN_COLUMN = 1000;

/** A place in the document, on a lane that stands for all of it. */
export function alongLane(y: number, contentHeight: number, laneHeight: number): number {
  if (!(contentHeight > 0)) return 0;
  return Math.min(1, Math.max(0, y / contentHeight)) * laneHeight;
}

/** Drops marks that would touch the one above. The first keeps its color. */
export function apart<T extends { at: number }>(marks: readonly T[], gap: number): T[] {
  const kept: T[] = [];
  for (const mark of [...marks].sort((a, b) => a.at - b.at)) {
    const last = kept.at(-1);
    if (!last || mark.at - last.at >= gap) kept.push(mark);
  }
  return kept;
}

/** Which ticks have room for their number: higher-level headings choose first. */
export function numbered(ticks: readonly { at: number; level: number }[], gap: number): boolean[] {
  const has = ticks.map(() => false);
  const order = ticks.map((_, i) => i).sort((a, b) => ticks[a].level - ticks[b].level || a - b);
  const taken: number[] = [];
  for (const i of order) {
    if (taken.some((at) => Math.abs(at - ticks[i].at) < gap)) continue;
    taken.push(ticks[i].at);
    has[i] = true;
  }
  return has;
}

let form: "full" | "slim" | null = null;
let notify = () => {};
// As in key-column.ts: the perf suite loads editor-stage as plain TypeScript.
const track = createSubscriber((update) => {
  notify = update;
});

/** The scale on show, or null. */
export function consoleScaleForm(): typeof form {
  track();
  return form;
}

/** Width the scale takes from the text and its cards, beyond the padding that is there anyway. */
export function consoleScaleReserve(): number {
  return consoleScaleForm() === "full" ? FULL_SCALE_PX : 0;
}

/** Mount on the scale: publishes its form on <html>, for the CSS and the margin's budget. */
export function consoleScale(node: HTMLElement) {
  const root = document.documentElement;
  const column = node.parentElement;
  const forced = window.matchMedia("(forced-colors: active)");

  function set(next: typeof form): void {
    if (next === form) return;
    form = next;
    if (next) root.setAttribute(ATTR, next);
    else root.removeAttribute(ATTR);
    notify();
  }
  function update(): void {
    // Its blocks are told apart by color alone.
    if (!column || forced.matches || root.dataset.highContrast === "true") return set(null);
    set(column.clientWidth >= FULL_SCALE_MIN_COLUMN ? "full" : "slim");
  }

  update();
  const size = new ResizeObserver(update);
  if (column) size.observe(column);
  const contrast = new MutationObserver(update);
  contrast.observe(root, { attributeFilter: ["data-high-contrast"] });
  forced.addEventListener("change", update);
  return {
    destroy(): void {
      size.disconnect();
      contrast.disconnect();
      forced.removeEventListener("change", update);
      set(null);
    },
  };
}

/** Where `read` finds something on screen, or null: it throws on a stale position. */
export function found(read: () => number): number | null {
  try {
    const y = read();
    return Number.isFinite(y) ? y : null;
  } catch {
    return null;
  }
}
