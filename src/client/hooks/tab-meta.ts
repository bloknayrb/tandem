import type { DocListEntry, OpenTab } from "../types";

/**
 * The fields the server owns and can change while a tab stays open: Save As
 * keeps the room but changes the name, path and source (#827, #1017), and
 * "Make editable" clears `readOnly` (#1590). A field missing here goes stale
 * in the tab until the window reloads.
 */
const SERVER_FIELDS = [
  "fileName",
  "filePath",
  "format",
  "readOnly",
  "source",
  "editable",
] as const satisfies readonly (keyof DocListEntry)[];

/** `tab` with the server's current fields; the same object when none changed, to avoid a rerender. */
export function refreshTabMeta(tab: OpenTab, entry: DocListEntry): OpenTab {
  if (SERVER_FIELDS.every((field) => entry[field] === tab[field])) return tab;
  const fresh = Object.fromEntries(SERVER_FIELDS.map((field) => [field, entry[field]]));
  return { ...tab, ...fresh };
}
