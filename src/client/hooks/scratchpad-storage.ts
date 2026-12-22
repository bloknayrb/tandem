/** localStorage for scratchpad copies. Storage can be off or full, so nothing here throws. */

/** Beside a content key: which edits that text holds (`encodeHeldEdits`). */
export function heldEditsKey(contentKey: string): string {
  return `${contentKey}:held`;
}

export interface SavedCopy {
  blocks: string;
  held: string | null;
}

export function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** False when nothing was stored: storage is off, or full. */
export function writeStorage(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false; // Recovery silently degrades; never crash.
  }
}

export function removeStorage(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function readCopy(key: string): SavedCopy | null {
  const blocks = readStorage(key);
  return blocks === null ? null : { blocks, held: readStorage(heldEditsKey(key)) };
}

export function removeCopy(key: string): void {
  removeStorage(key);
  removeStorage(heldEditsKey(key));
}
