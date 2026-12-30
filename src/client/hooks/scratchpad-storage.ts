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

/** Every key starting with `prefix`; none when storage is off. */
export function keysWithPrefix(prefix: string): string[] {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(prefix) && !isHeldKey(key));
  } catch {
    return [];
  }
}

function isHeldKey(key: string): boolean {
  return key.endsWith(heldEditsKey(""));
}

export function readCopy(key: string): SavedCopy | null {
  const blocks = readStorage(key);
  return blocks === null ? null : { blocks, held: readStorage(heldEditsKey(key)) };
}

export function removeCopy(key: string): void {
  removeStorage(key);
  removeStorage(heldEditsKey(key));
}

/**
 * Store text with its record of which edits it holds. The old record goes
 * first: new text beside an old record would claim that nothing is missing.
 * With no room for the new text the old text stays, and so does its record.
 */
export function writeCopy(key: string, { blocks, held }: SavedCopy): boolean {
  const old = readStorage(heldEditsKey(key));
  removeStorage(heldEditsKey(key));
  if (!writeStorage(key, blocks)) {
    if (old !== null) writeStorage(heldEditsKey(key), old);
    return false;
  }
  if (held !== null) writeStorage(heldEditsKey(key), held);
  return true;
}

/**
 * Delete the pre-#1387 unscoped keys (`tandem:scratchpad:<uuid>` and
 * `tandem:scratchpad:latest`) on hook creation, without reading them.
 *
 * Nothing addresses those keys any more, so left alone they sit in the user's
 * browser forever holding document text — and it is precisely the text that
 * crossed installs, so "forever" is the wrong retention for it.
 *
 * Deliberately a purge and not a migration. Adopting a legacy value would have
 * to guess which install wrote it, and the whole class of gated read-throughs
 * was rejected on the plan: the gating condition is not client-detectable, so
 * every variant fails open on a foreign install's content. The cost is one
 * release's worth of unsaved scratchpad text for someone upgrading mid-edit —
 * already the accepted cost of not reading these at all. This only makes the
 * loss immediate instead of leaving the content behind to be lost silently.
 *
 * The discriminator is segment count: a scoped key is
 * `tandem:scratchpad:<install>:<uuid|latest>` (four segments) and neither an
 * install id (8 hex chars) nor a `randomUUID()` contains a colon, so exactly
 * three segments means legacy. The `tandem:scratchpad:` prefix check is the
 * other half of the guard and is load-bearing: `tandem:headingCollapse:<docId>`
 * is a real neighbour with the same segment count, and sweeping it would wipe
 * every user's heading-collapse state on every start.
 *
 * Scoped keys belonging to an install this browser no longer talks to are
 * deliberately NOT swept. Two installs alternate legitimately on one machine —
 * the desktop sidecar and a dev server take turns on the same port — so
 * "not the current install" does not mean "dead", and deleting on that basis
 * would destroy a real draft. Growth is bounded in practice because the paths
 * that vary are fixed, not per-run (`playwright.config.ts` pins
 * `/tmp/tandem-e2e-data`, design baselines pin their own); a user accumulates
 * one or two ids for life, and a new one is minted only by something as rare as
 * an app-data root move.
 */
export function purgeLegacyScratchpadKeys(): void {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key === null) continue;
      if (!key.startsWith("tandem:scratchpad:")) continue;
      if (key.split(":").length === 3) doomed.push(key);
    }
    // Collected first: removing during the walk reindexes localStorage under
    // the loop and would skip every other match.
    for (const key of doomed) localStorage.removeItem(key);
  } catch {
    // Ignore — storage-disabled browsers (CLAUDE.md gotcha). A SecurityError
    // mid-loop leaves a PARTIAL purge rather than none; harmless, since this
    // runs again on the next hook creation and nothing writes these keys.
  }
}
