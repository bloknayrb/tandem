/**
 * Which scratchpads are the user's own, as far as this window knows, so that
 * the + button goes back to one of them only.
 *
 * An AI opens scratchpads too (`tandem_scratchpad`), often empty and about to
 * be filled, and closes them again, which drops their text. The server knows who
 * opened one and doesn't publish it (the owner doesn't tell: Tandem's own Claude
 * holds one as the default too). So the user's are those this window asked for,
 * and those that were there when it loaded: an empty one comes back after a
 * restart. Two things it gets wrong: an AI's empty scratchpad that was open at a
 * reload counts as the user's, and one made in another window doesn't.
 */
import { isScratchpadPath } from "../../shared/paths.js";
import { onFirstSync } from "../editor/first-sync.js";
import type { OpenTab } from "../types.js";

/** Past this, a scratchpad that never showed up holds nothing back. */
const ARRIVAL_MS = 5000;

const own = new Set<string>();
let loaded = false;
let current: readonly OpenTab[] = [];
let arriving: { id: string; since: number } | null = null;

export function isOwnScratchpad(tab: OpenTab): boolean {
  return own.has(tab.id);
}

/**
 * Whether a scratchpad this window asked for has still to open with its
 * content. Until then another press of + means the same one.
 */
export function scratchpadIsArriving(): boolean {
  return arriving !== null && Date.now() - arriving.since < ARRIVAL_MS;
}

/** Call with every new list of tabs. */
export function noteTabs(tabs: readonly OpenTab[]): void {
  if (!loaded && tabs.length > 0) {
    loaded = true;
    for (const tab of tabs) if (isScratchpadPath(tab.filePath)) own.add(tab.id);
  }
  current = tabs;
  settle();
}

/** Call with the server's answer to this window's request for a scratchpad. */
export async function noteScratchpadMade(res: Response): Promise<void> {
  const body = (await res.json().catch(() => null)) as { data?: { documentId?: string } } | null;
  const id = body?.data?.documentId;
  if (!id) return;
  own.add(id);
  arriving = { id, since: Date.now() };
  settle();
}

/** The tab can open before the answer comes, or after it. */
function settle(): void {
  if (!arriving) return;
  const { id } = arriving;
  const tab = current.find((t) => t.id === id);
  if (!tab) return;
  onFirstSync(tab.ydoc, () => {
    if (arriving?.id === id) arriving = null;
  });
}
