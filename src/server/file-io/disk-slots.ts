/**
 * Who may be asking the disk for what an open document names. A call to a
 * network drive that has gone may never return, and it holds one of the few
 * threads that Node reads every disk with. So at most two are out at once: one
 * or two look for a linked note, and never more than one for pictures.
 */
const out = new Set<string>();

const MAX_OUT = 2;

/** For pictures, of any document. No folder's path is empty. */
export const PICTURES = "";

/** One at a time for each key: a document's folder, for a link in it, or {@link PICTURES}. Null when there is none; call it when the work has settled. */
export function takeDiskSlot(key: string): (() => void) | null {
  if (out.has(key) || out.size >= MAX_OUT) return null;
  out.add(key);
  return () => void out.delete(key);
}
