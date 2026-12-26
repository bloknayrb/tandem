import type * as Y from "yjs";

/**
 * Documents whose content has not arrived from the server yet. An editor over
 * one looks empty, and anything typed into it would be merged as a paragraph of
 * its own at the top or bottom of the user's file (`extensions/first-sync-guard.ts`).
 *
 * Kept here, not read off `provider.synced`: that is false again whenever the
 * connection drops, when typing has to work. Each with what to run on arrival.
 */
const awaiting = new WeakMap<Y.Doc, Set<() => void>>();

/** Call when `ydoc`'s provider is made. */
export function trackFirstSync(
  ydoc: Y.Doc,
  provider: { on(event: "synced", fn: (e: { state: boolean }) => void): unknown },
): void {
  awaiting.set(ydoc, new Set());
  provider.on("synced", ({ state }) => {
    const pending = awaiting.get(ydoc);
    if (!state || !pending) return;
    awaiting.delete(ydoc);
    for (const run of pending) run();
  });
}

/** False for a document nobody tracks, so nothing is ever held for good. */
export function awaitsFirstSync(ydoc: Y.Doc): boolean {
  return awaiting.has(ydoc);
}

/** Run `fn` once `ydoc` has its content, or now if it does. Returns the way to call it off. */
export function onFirstSync(ydoc: Y.Doc, fn: () => void): () => void {
  const pending = awaiting.get(ydoc);
  if (!pending) {
    fn();
    return () => {};
  }
  pending.add(fn);
  return () => void pending.delete(fn);
}
