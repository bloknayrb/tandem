/**
 * The list markers a save writes: an item's own when it is still right, else
 * a fresh one in its list's style. Split from save.ts for size.
 */
import type { List, ListItem } from "mdast";
import type { ListBlock, PmdItem } from "./blocks.js";
import { listChar, listMarker } from "./write.js";

/** The width to indent an item's content under `marker`. */
export function itemWidth(marker: string, disk: PmdItem | undefined): number {
  if (disk && marker === disk.marker) return disk.contentCol;
  // A marker alone on its line sets its content one column after it.
  return /[ \t]$/.test(marker) ? marker.length : marker.length + 1;
}

/** A list marker's parts: indent, number (or bullet), delimiter, spacing. */
const MARKER_RE = /^( {0,3})(\d{1,9}|[-+*])([.)]?)([ \t]*)$/;

/**
 * A fresh marker in the disk list's style. CommonMark starts a new list at a
 * different bullet character or number delimiter, so a fresh `- ` in a `*`
 * list, or `3. ` in a `1)` list, would split the list in two.
 */
function styled(fresh: string, disk: ListBlock | undefined, near?: PmdItem): string {
  const first = disk?.items[0]?.marker.match(MARKER_RE);
  if (!first) return fresh;
  // Indent and spacing come from the disk item beside it, since each item
  // sits at its own indent: one at another would nest in, or take in, its
  // neighbour. Its spaces after the marker too (`-   item`); a tab's width
  // depends on its column, so a fresh marker keeps one space there.
  const side = near?.marker.match(MARKER_RE) ?? first;
  const spaced = /^ +$/.test(side[4]) ? fresh.replace(/ $/, side[4]) : fresh;
  const out = `${side[1]}${spaced}`;
  if (!disk?.node.ordered) return out.replace("-", first[2]);
  return first[3] === ")" ? out.replace(".", ")") : out;
}

/**
 * An empty item's marker is read without the space after it (`- `), so once
 * the item has content the space goes back: kept bare, the marker would put
 * the new text on the line below it (`-` then `  text`).
 */
export function spacedIfFilled(
  marker: string,
  disk: PmdItem | undefined,
  item: ListItem | undefined,
): string {
  const wasEmpty = disk !== undefined && disk.node.children.length === 0;
  // The editor holds an empty item as one empty paragraph.
  const filled = (item?.children ?? []).some(
    (c) => c.type !== "paragraph" || c.children.length > 0,
  );
  return wasEmpty && filled && !/[ \t]$/.test(marker) ? `${marker} ` : marker;
}

/** The marker to write for an item: its own when still right, else a fresh one. */
export function itemMarker(
  disk: PmdItem | undefined,
  list: List,
  index: number,
  at: ListAt,
): string {
  // A list switched between bulleted and numbered is marked afresh, away
  // from the bullet or delimiter of a list of its new kind beside it.
  if ((at.disk.node.ordered === true) !== (list.ordered === true)) {
    return listMarker(list, index, listChar(list, at.avoid));
  }
  const counting = at.counting;
  const fresh = (k: number) => styled(listMarker(list, k), at.disk, at.near);
  // A new item in a list that did not count up on disk (all `1.`) takes the
  // first item's number, keeping that style.
  if (!disk) return list.ordered && !counting ? fresh(0) : fresh(index);
  if (!list.ordered) return disk.marker;
  // A list that counted up on disk is renumbered after an insert or delete;
  // one written in another style (all `1.`) keeps its numbers, except the
  // first, which carries the start.
  if (counting || index === 0) return numberLike(disk.marker, fresh(index));
  return disk.marker;
}

/**
 * A fresh number marker written in the disk marker's style: zero-padded to
 * its width when it was (`01. `), so an item whose number is unchanged keeps
 * its marker byte for byte.
 */
function numberLike(diskMarker: string, fresh: string): string {
  const disk = diskMarker.match(MARKER_RE);
  const made = fresh.match(MARKER_RE);
  if (!disk || !made) return fresh;
  const [, indent, digits, , space] = disk;
  const number = digits.startsWith("0") ? made[2].padStart(digits.length, "0") : made[2];
  const out = `${indent}${number}${made[3]}${space}`;
  // A different number keeps the disk's spacing only while the content
  // column stays put and is the marker's length (a tab sets its own column).
  if (space.includes("\t")) return out === diskMarker ? out : `${indent}${number}${made[3]} `;
  return out.length === diskMarker.length || space === "" ? out : `${indent}${number}${made[3]} `;
}

/** Did the list on disk number its items start, start + 1, …, or have no numbers? */
export function countsUp(disk: ListBlock): boolean {
  // A bulleted list made numbered is numbered afresh.
  if (!disk.node.ordered) return true;
  const nums = disk.items.map((it) => Number.parseInt(it.marker.trimStart(), 10));
  return nums.every((n, k) => n === nums[0] + k);
}

/** What an item needs of its list on disk. */
export interface ListAt {
  counting: boolean;
  disk: ListBlock;
  /** Bullets or delimiters of the lists of its kind beside it. */
  avoid?: string;
  /** The disk item nearest before it (else after it), whose indent a new marker takes. */
  near?: PmdItem;
}

/**
 * A marker whose spacing holds a tab, respelled with one space: a tab's
 * width depends on its column, so a width worked out from the marker's
 * length needs none.
 */
export function untabbed(marker: string): string {
  return marker.includes("\t") ? marker.replace(/[ \t]+$/, " ") : marker;
}

/**
 * The column after a marker's own characters (its spacing left out). While
 * it is the disk's marker over a box alone on its line, the reader's count
 * (in columns, so a tab in the indent counts as it reads); else its length.
 */
export function markerEnd(marker: string, disk: PmdItem | undefined): number {
  const own = marker.trimEnd();
  if (disk?.box?.alone && own === disk.marker.trimEnd()) {
    return disk.contentCol - 1;
  }
  return own.length;
}

/** The content column after a marker whose spacing holds no tab: one space at least. */
export function widthAfter(marker: string, disk: PmdItem | undefined): number {
  return markerEnd(marker, disk) + Math.max(1, marker.length - marker.trimEnd().length);
}

/** The marker to write for an item, and the width its content goes at. */
export function markerOf(
  e: { disk?: PmdItem; node: ListItem },
  list: List,
  index: number,
  at: ListAt,
): { marker: string; width: number } {
  const kept = spacedIfFilled(itemMarker(e.disk, list, index, at), e.disk, list.children[index]);
  // A box alone on its line set the content one column after the marker;
  // with the box gone, the marker's own spaces set it, as counted by length.
  if (e.disk?.box?.alone === true && e.node.checked == null) {
    const marker = untabbed(kept);
    return { marker, width: widthAfter(marker, e.disk) };
  }
  return { marker: kept, width: itemWidth(kept, e.disk) };
}
