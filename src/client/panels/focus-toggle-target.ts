/**
 * After a keyboard-driven toggle the activated element unmounts (collapse
 * zone → peek strip and vice versa). Without explicit focus restoration the
 * browser drops focus to <body> and the user loses their tab position.
 * queueMicrotask defers until after Svelte mounts the replacement element.
 */
export function focusToggleTarget(side: "left" | "right", nextVisible: boolean): void {
  queueMicrotask(() => {
    const id = nextVisible ? `panel-edge-collapse-${side}` : `peek-strip-${side}`;
    const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (el) {
      el.focus();
    } else {
      console.warn(`[tandem] focusToggleTarget: ${id} not mounted; focus dropped to body`);
    }
  });
}
