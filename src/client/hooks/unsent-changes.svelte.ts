/**
 * What the server has not received while the connection is down
 * (#1134): the comments to mark "Not saved yet", and whether closing the window
 * would lose anything. Yjs sends it all once the connection is back, and
 * `window-copy.ts` carries it across a server restart, but only for as long as
 * this window stays open.
 */
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS, Y_MAP_CHAT } from "../../shared/constants.js";

/** The events of `HocuspocusProvider` this needs. */
interface Connection {
  on(event: "status", fn: (e: { status: string }) => void): unknown;
  on(event: "unsyncedChanges", fn: (e: { number: number }) => void): unknown;
}

interface Unsent {
  /** Down from a dropped connection until the server has everything again. */
  down: boolean;
  text: boolean;
  /** A comment deleted, or a chat message sent: no comment card to mark. */
  other: boolean;
  /** Comments added or changed, by id. */
  marked: SvelteSet<string>;
}

const documents = new SvelteMap<Y.Doc, Unsent>();

/**
 * Follow a document, or the control room (chat), until it is destroyed. Call
 * when its provider is made. Replies are not here: they are sent over HTTP,
 * which says so when it fails.
 */
export function trackUnsentChanges(ydoc: Y.Doc, provider: Connection): void {
  const unsent: Unsent = $state({
    down: false,
    text: false,
    other: false,
    marked: new SvelteSet(),
  });
  documents.set(ydoc, unsent);

  const annotations = ydoc.getMap(Y_MAP_ANNOTATIONS);
  annotations.observe((event, tr) => {
    if (!tr.local) return;
    for (const id of event.keysChanged) {
      if (annotations.has(id)) {
        unsent.marked.add(id);
      } else {
        unsent.marked.delete(id);
        unsent.other = true;
      }
    }
  });
  ydoc.getMap(Y_MAP_CHAT).observe((event, tr) => {
    if (tr.local && event.keysChanged.size > 0) unsent.other = true;
  });
  // The body only: the cursor and read marks are written to the same Y.Doc, and
  // moving the cursor is not an edit.
  ydoc.getXmlFragment("default").observeDeep((_events, tr) => {
    if (tr.local) unsent.text = true;
  });

  provider.on("status", ({ status }) => {
    if (status !== "connected") unsent.down = true;
  });
  // Not on "connected", nor `hasUnsyncedChanges`: a restarted server that
  // refuses this window says "connected" too, and each reconnect sets the count
  // to 1 before the server has accepted anything.
  provider.on("unsyncedChanges", ({ number }) => {
    if (number > 0) return;
    unsent.down = false;
    unsent.text = false;
    unsent.other = false;
    unsent.marked.clear();
  });
  ydoc.on("destroy", () => documents.delete(ydoc));
}

/** Whether text typed here has not been acknowledged, connected or not. */
export function hasUnsentText(ydoc: Y.Doc): boolean {
  return documents.get(ydoc)?.text ?? false;
}

export function isAnnotationUnsent(id: string): boolean {
  for (const { down, marked } of documents.values()) {
    if (down && marked.has(id)) return true;
  }
  return false;
}

/**
 * Whether the server has acknowledged every change made here, connected or not.
 * One gap: a reconnect restarts the count, so an answer to an earlier update can
 * end it a moment early.
 */
export function allChangesReceived(): boolean {
  for (const { text, other, marked } of documents.values()) {
    if (text || other || marked.size > 0) return false;
  }
  return true;
}

/** Whether closing the window now would lose something. */
export function hasUnsentChanges(): boolean {
  for (const { down, text, other, marked } of documents.values()) {
    if (down && (text || other || marked.size > 0)) return true;
  }
  return false;
}
