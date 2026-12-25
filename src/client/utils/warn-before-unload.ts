/**
 * Ask before the page is closed or reloaded while `wouldLose()` is true.
 * Returns the cleanup, so it can be the whole body of an `$effect`.
 */
export function warnBeforeUnload(wouldLose: () => boolean): () => void {
  const onBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (!wouldLose()) return;
    event.preventDefault();
    // Older browsers need it set; the string is not shown.
    event.returnValue = "You have unsaved changes.";
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  return () => window.removeEventListener("beforeunload", onBeforeUnload);
}
