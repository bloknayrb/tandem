/**
 * The browser's own copy of a scratchpad against the one the server reopened (#2361).
 *
 * The server's session file is usually the better copy: it has the block
 * structure and the notes, and is at most a few seconds behind. It can still
 * miss text that never reached the server, because it was typed while the
 * server was down or in the last moment before a crash. That copy must not be
 * merged into the room (an old Y.Doc also carries old `documentMeta`) and must
 * not be overwritten by it, so it is set aside for the next empty scratchpad.
 */
import * as Y from "yjs";
import { withBrowser } from "../../shared/origins.js";
import { arrayBufferToBase64 } from "../utils/fileUpload.js";

/**
 * Nothing but empty paragraphs. Asked of structure, not text: an image, a rule,
 * an empty table or a line break is content a recovery must not replace and a
 * close must warn about.
 */
export function isBlankFragment(fragment: Y.XmlFragment): boolean {
  return fragment
    .toArray()
    .every(
      (block) =>
        block instanceof Y.XmlElement &&
        block.nodeName === "paragraph" &&
        block
          .toArray()
          .every((child) => child instanceof Y.XmlText && child.toDelta().length === 0),
    );
}

/** Which edits `ydoc` holds, as text for localStorage. */
export function encodeHeldEdits(ydoc: Y.Doc): string {
  return arrayBufferToBase64(Y.encodeStateVector(ydoc).slice().buffer);
}

/**
 * Whether `ydoc` holds every edit in `encoded`. Deletions don't count (Yjs
 * keeps no clock for them), so text deleted offline comes back, which loses
 * nothing. An unreadable value counts as not held, which at worst sets aside a
 * copy nobody needed.
 */
export function holdsEdits(ydoc: Y.Doc, encoded: string): boolean {
  try {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    return [...Y.decodeStateVector(bytes)].every(
      ([client, clock]) => Y.getState(ydoc.store, client) >= clock,
    );
  } catch {
    return false;
  }
}

/** FNV-1a: a stable 32-bit number for a string. */
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * Put `blocks` into an empty scratchpad.
 *
 * Every open window sees the same empty scratchpad and the same stored text at
 * about the same moment, and each one fills it. Inserted the ordinary way, the
 * text would appear once per window. So the insert is built in a throwaway doc
 * whose client id comes from `seed`: each window makes the very same Yjs
 * update, and Yjs applies an update it already has only once.
 */
export function fillBlank(ydoc: Y.Doc, blocks: Y.XmlElement[], seed: string): void {
  const source = new Y.Doc();
  source.clientID = hash32(seed);
  withBrowser(source, () => source.getXmlFragment("default").insert(0, blocks));
  const update = Y.encodeStateAsUpdate(source);
  source.destroy();
  withBrowser(ydoc, () => {
    const fragment = ydoc.getXmlFragment("default");
    // Clear any default empty paragraph y-prosemirror may have created.
    if (fragment.length > 0) fragment.delete(0, fragment.length);
    Y.applyUpdate(ydoc, update);
  });
}
