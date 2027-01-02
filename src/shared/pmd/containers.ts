/**
 * The containers the page-editing mode walks into (lists, items, quotes):
 * each editor node kind with the element the editor draws it as. The one
 * list: `CONTAINERS` (leaf-walk.ts), the CSS scope (`CONTAINER_TAGS`,
 * page-css.ts) and the DOM walks (leaves.ts, flow-lengths.ts) read it, so
 * a kind added here reaches all of them (PR 3027 review 2, finding 6).
 */
export const CONTAINER_ELEMENTS: Readonly<Record<string, string>> = Object.freeze({
  bulletList: "UL",
  orderedList: "OL",
  listItem: "LI",
  blockquote: "BLOCKQUOTE",
});
