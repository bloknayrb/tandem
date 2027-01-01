/**
 * The `.tab-flip` wrappers currently in the strip, in render order. Walks live
 * children rather than querying by tab id for the same reason the adaptive-floor
 * pass does: a closing tab lingers ~200ms with its testid intact.
 */
export function tabWrappers(el: HTMLElement): HTMLElement[] {
  return Array.from(el.children).filter(
    (c): c is HTMLElement => c instanceof HTMLElement && c.classList.contains("tab-flip"),
  );
}

/**
 * The wrappers this gesture may touch: everything except a tab on its way out.
 *
 * `inert` is Svelte's synchronous outro signal (`transitions.js` `out()`), and
 * excluding those is load-bearing — `fix()` *appends* to the same inline
 * `transform`, so clearing it would fling a closing tab to the container origin
 * for the rest of its collapse.
 *
 * Deliberately NOT filtered on `isConnected`. Writing inline style to a
 * detached node is an unobservable no-op, so the check buys nothing — while on
 * the teardown path it would skip every wrapper and silently turn the destroy
 * clear into a no-op (which is exactly what the unmount test caught).
 */
export function liveWrappers(wrappers: HTMLElement[]): HTMLElement[] {
  return wrappers.filter((w) => !w.inert);
}
