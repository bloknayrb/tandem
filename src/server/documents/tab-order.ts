/**
 * The tabs the last run left open, in tab order, so a restart brings them back
 * the same way round. `restoreCtrlSession` reads them out of the restored
 * `CTRL_ROOM` list before it wipes that list; `restoreOpenDocuments` opens the
 * session files, which are listed newest-written first, in this order.
 *
 * Matched by file path, never by document id: a renamed document keeps its old
 * id until the restart, and then gets the id of its new path.
 */

/** The previous run's tabs, as read back from its `CTRL_ROOM` session. */
export interface PreviousTabs {
  /** File paths in tab order. */
  paths: string[];
  /** The active document's id in that run. */
  activeId: string | null;
  /** The active document's path, where the list held it. */
  activePath: string | null;
}

/** Read the list off a restored `CTRL_ROOM`. It comes from disk, so every field is checked. */
export function readPreviousTabs(openDocuments: unknown, activeId: unknown): PreviousTabs {
  const entries: { id: unknown; filePath: string }[] = [];
  for (const entry of Array.isArray(openDocuments) ? openDocuments : []) {
    const { id, filePath } = (entry ?? {}) as { id?: unknown; filePath?: unknown };
    if (typeof filePath === "string") entries.push({ id, filePath });
  }
  const active = typeof activeId === "string" ? activeId : null;
  return {
    paths: entries.map((e) => e.filePath),
    activeId: active,
    activePath: active === null ? null : (entries.find((e) => e.id === active)?.filePath ?? null),
  };
}

/**
 * `sessions` (newest-written first) in the previous tab order. One the list did
 * not hold goes after the rest, oldest-written first, which is the order such
 * tabs were most likely opened in.
 */
export function inTabOrder<T extends { filePath: string }>(
  sessions: readonly T[],
  previous: PreviousTabs | null,
): T[] {
  const paths = previous?.paths ?? [];
  const place = new Map(paths.map((filePath, i) => [filePath, i]));
  const placeOf = (s: T) => place.get(s.filePath) ?? paths.length;
  return [...sessions].reverse().sort((a, b) => placeOf(a) - placeOf(b));
}

/** Which of the reopened documents was active, by id, or by path where a rename changed the id. */
export function previousActiveId(
  open: ReadonlyMap<string, { filePath: string }>,
  previous: PreviousTabs | null,
): string | null {
  if (!previous?.activeId) return null;
  if (open.has(previous.activeId)) return previous.activeId;
  for (const [id, doc] of open) if (doc.filePath === previous.activePath) return id;
  return null;
}
