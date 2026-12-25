/**
 * Document-level "event landed outside this node" subscription helper.
 *
 * Replaces the duplicated `contains(target)` guard that previously lived in
 * both `Toolbar.svelte` (scroll-based dismiss) and `HighlightColorPicker.svelte`
 * (mousedown-based dismiss). See #589.
 *
 * Call sites still decide what "dismiss" means and apply any caller-specific
 * extra guards (e.g. Toolbar skips dismiss while focus is anywhere inside the
 * popup — see its `popupHasFocus()`, which is deliberately wider than "the
 * composer textarea has the caret"). This module only owns the contains-check
 * and listener lifecycle.
 */

export type OutsideEventType = "mousedown" | "pointerdown" | "scroll";

/**
 * Attach a document-level handler that fires when one of `eventTypes` lands
 * outside the element returned by `getElement`. Returns a cleanup function
 * that removes the listeners — pass it back from `$effect` to scope the
 * subscription to the effect's lifetime.
 *
 * `getElement` is a getter rather than a plain `HTMLElement` so that callers
 * using `bind:this` (which is null on first effect run) work without
 * special-casing.
 *
 * @param getElement Accessor returning the host element, or null if it hasn't mounted yet.
 * @param eventTypes Events to listen for. `"scroll"` always needs `capture: true` to fire for inner-scroll containers.
 * @param onOutside Fired when the event target is not inside the element.
 * @param options.capture Defaults to `true` (matches both prior call sites).
 */
export function onOutsideEvent(
  getElement: () => HTMLElement | null,
  eventTypes: readonly OutsideEventType[],
  onOutside: (event: Event) => void,
  options: { capture?: boolean } = {},
): () => void {
  const { capture = true } = options;

  // The press that opened the popup may still be on its way up to `document`:
  // the browser runs microtasks between listeners, so Svelte can mount the popup
  // and subscribe here mid-event. That press must not close what it just opened.
  // Scripted `dispatchEvent` runs no microtasks, so only a real press shows this.
  let opening = window.event;
  const release = setTimeout(() => {
    opening = undefined;
  });

  function handle(event: Event) {
    if (event === opening) return;
    const el = getElement();
    if (!el) return;
    if (event.target instanceof Node && el.contains(event.target)) return;
    onOutside(event);
  }

  for (const t of eventTypes) document.addEventListener(t, handle, capture);

  return () => {
    clearTimeout(release);
    for (const t of eventTypes) document.removeEventListener(t, handle, capture);
  };
}

/**
 * True when `target` sits inside a Tauri drag region that has NOT been
 * opted out via `data-tauri-drag-region="false"`. Used by outside-click
 * dismiss handlers to ignore clicks on actual drag surface (which can't
 * really be "outside" anything) while still honoring interactive
 * descendants that opted themselves back into clickability.
 */
export function isInActiveDragRegion(target: Element): boolean {
  const drag = target.closest?.("[data-tauri-drag-region]");
  return !!drag && drag.getAttribute("data-tauri-drag-region") !== "false";
}
