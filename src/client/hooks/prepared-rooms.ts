/**
 * After a server restart, the control room and the document on screen are
 * brought up to date BEFORE the window lets go of its old ones, so the editor
 * the user is typing in is replaced by one that already has its content.
 *
 * Only new Y.Docs are made here. The old ones are never touched, and nothing
 * else follows the new ones (`window-copy.ts`, the tab list) until the swap.
 */
import type * as Y from "yjs";
import { sleep } from "../utils/sleep.js";

interface Connection {
  readonly synced: boolean;
  on(event: "synced", fn: (e: { state: boolean }) => void): unknown;
  on(event: "authenticationFailed", fn: () => void): unknown;
  off(event: "authenticationFailed", fn: () => void): unknown;
  destroy(): void;
}

export interface Room<P extends Connection = Connection> {
  ydoc: Y.Doc;
  provider: P;
}

export interface PreparedRooms<C extends Room, D extends Room> {
  control: C;
  documents: Map<string, D>;
}

export function destroyRoom(room: Room): void {
  room.provider.destroy();
  room.ydoc.destroy();
}

/** Long: the old editor stays usable meanwhile, and a large document takes time. */
export const PREPARE_TIMEOUT_MS = 30_000;
const POLL_MS = 50;

/**
 * The rooms for a swap, or null when there is nothing to swap to (the server
 * went away or restarted again, or the window is closing): the caller keeps the
 * old ones and asks again. A document that has not arrived when the time is up
 * is handed over as it is, so a slow one cannot hold the window back for good.
 */
export async function prepareRooms<C extends Room, D extends Room>(deps: {
  openControl: () => C;
  openDocument: (id: string) => D;
  /** The document the window will show, read from the synced control room. */
  shownDocument: (control: Y.Doc) => string | null;
  /** An input method is mid-word in the old editor: replacing it would lose the word. */
  isComposing: () => boolean;
  isDestroyed: () => boolean;
}): Promise<PreparedRooms<C, D> | null> {
  const deadline = Date.now() + PREPARE_TIMEOUT_MS;
  const documents = new Map<string, D>();
  let refused = false;
  const onRefused = () => {
    refused = true;
  };
  const open = <R extends Room>(room: R): R => {
    room.provider.on("authenticationFailed", onRefused);
    return room;
  };
  const control = open(deps.openControl());
  const over = () => refused || deps.isDestroyed();
  const waitWhile = async (busy: () => boolean) => {
    while (busy() && !over() && Date.now() < deadline) await sleep(POLL_MS);
  };

  const run = async (): Promise<boolean> => {
    await waitWhile(() => !control.provider.synced);
    if (over() || !control.provider.synced) return false;
    while (true) {
      const id = deps.shownDocument(control.ydoc);
      // The user, or an AI, may change document meanwhile.
      const isShown = () => deps.shownDocument(control.ydoc) === id;
      if (id !== null && !documents.has(id)) documents.set(id, open(deps.openDocument(id)));
      const shown = id === null ? undefined : documents.get(id);
      if (shown) await waitWhile(() => !shown.provider.synced && isShown());
      await waitWhile(deps.isComposing);
      // Dropped again since: whatever comes back is asked afresh.
      if (over() || !control.provider.synced) return false;
      if (isShown() || Date.now() >= deadline) return true;
    }
  };

  let ready = false;
  try {
    ready = await run();
  } finally {
    if (!ready) for (const room of [control, ...documents.values()]) destroyRoom(room);
  }
  if (!ready) return null;
  for (const room of [control, ...documents.values()])
    room.provider.off("authenticationFailed", onRefused);
  return { control, documents };
}

/** Subscribe to `synced`, and answer at once for a provider that already is. */
export function onSynced(
  provider: Pick<Connection, "synced"> & {
    on(event: "synced", fn: (e: { state: boolean }) => void): unknown;
  },
  fn: (e: { state: boolean }) => void,
): void {
  provider.on("synced", fn);
  if (provider.synced) fn({ state: true });
}
