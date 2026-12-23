import { onOutsideEvent } from "../utils/dismiss-outside.js";

/**
 * Svelte action: calls handler when a click (mousedown) occurs outside the node.
 * The handler receives the originating MouseEvent so callers can perform
 * additional target checks (e.g. ignoring clicks on a toggle button).
 */
export function clickOutside(node: HTMLElement, handler: (event: MouseEvent) => void) {
  const destroy = onOutsideEvent(
    () => node,
    ["mousedown"],
    (event) => handler(event as MouseEvent),
    { capture: false },
  );
  return { destroy };
}
