import type { SelectionToolbarPosition } from "../editor/toolbar/selection-toolbar";

interface Size {
  width: number;
  height: number;
}

/** Keeps a menu this far from the window's edges. */
export const EDGE_GAP_PX = 8;

/** A list is never capped below about one row, however short the window. */
export const MIN_LIST_PX = 40;

function clamp(start: number, size: number, limit: number): number {
  return Math.max(EDGE_GAP_PX, Math.min(start, limit - EDGE_GAP_PX - size));
}

/** Top-left for a menu opened at a point: beside the pointer, wholly in the window. */
export function menuPosition(point: { x: number; y: number }, menu: Size, window: Size) {
  return {
    left: clamp(point.x, menu.width, window.width),
    top: clamp(point.y, menu.height, window.height),
  };
}

/**
 * Place for a list under a line of text: above it instead when there is more
 * room there, and no taller than that room, so it scrolls when neither fits.
 * `window.top` is the foot of the title bar, which covers anything under it.
 * `was` is the side it is on already: it stays there while it fits, so a list
 * that shrinks as you type doesn't cross the line.
 */
export function linePosition(
  line: { left: number; top: number; bottom: number },
  menu: Size,
  window: Size & { top: number },
  was?: "above" | "below",
) {
  const roomAbove = line.top - window.top - 2 * EDGE_GAP_PX;
  const roomBelow = window.height - line.bottom - 2 * EDGE_GAP_PX;
  const above =
    menu.height > roomBelow ? roomAbove > roomBelow : was === "above" && menu.height <= roomAbove;
  const maxHeight = Math.max(MIN_LIST_PX, above ? roomAbove : roomBelow);
  return {
    side: above ? ("above" as const) : ("below" as const),
    left: clamp(line.left, menu.width, window.width),
    top: above
      ? line.top - EDGE_GAP_PX - Math.min(menu.height, maxHeight)
      : line.bottom + EDGE_GAP_PX,
    maxHeight,
  };
}

/** Top-left for a submenu: right of its parent item, or left where there is no room. */
export function submenuPosition(
  item: { left: number; right: number; top: number },
  menu: Size,
  window: Size,
) {
  const fitsRight = item.right + menu.width <= window.width - EDGE_GAP_PX;
  return {
    left: clamp(fitsRight ? item.right : item.left - menu.width, menu.width, window.width),
    top: clamp(item.top, menu.height, window.height),
  };
}

/** What was right-clicked: its row of text, and how far the selected words reach in it. */
export interface ClickedLine {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** A menu cut to about five rows still shows that it scrolls. */
const MIN_SCROLLING_MENU_PX = 200;

/** `top` is the foot of the title bar. `popupWidth` is the width the popup may use. */
export interface PairWindow extends Size {
  top: number;
  popupWidth: number;
}

export interface PairPlace {
  popup: SelectionToolbarPosition;
  menu: { left: number; top: number; maxHeight: number };
}

function popupPlace(
  line: ClickedLine,
  left: number,
  top: number,
  popup: Size,
  window: PairWindow,
): SelectionToolbarPosition {
  return {
    left: clamp(left, popup.width, window.popupWidth),
    top,
    bottom: window.height - top - popup.height,
    placement: top >= line.bottom ? "below" : "above", // it grows away from the line
  };
}

/** The same place, moved only as far as it takes to fit the window. */
export function keepInWindow(
  place: SelectionToolbarPosition,
  popup: Size,
  window: PairWindow,
): SelectionToolbarPosition {
  const lowest = window.height - EDGE_GAP_PX - popup.height;
  return {
    ...place,
    left: clamp(place.left, popup.width, window.popupWidth),
    top: Math.max(window.top, Math.min(place.top, lowest)),
    bottom: Math.max(
      EDGE_GAP_PX,
      Math.min(place.bottom, window.height - window.top - popup.height),
    ),
  };
}

/** The popup right above the clicked line, or null where it would reach the title bar. */
export function placeAboveLine(line: ClickedLine, x: number, popup: Size, window: PairWindow) {
  const top = line.top - EDGE_GAP_PX - popup.height;
  return top < window.top ? null : popupPlace(line, x, top, popup, window);
}

/**
 * Places for the selection popup and the right-click menu under it, as Word stands
 * its small toolbar over its menu: the clicked line between the two, else both on one
 * side of it, else beside the words with the popup still above the line. A menu that
 * must scroll comes after every place where it is whole. When nothing leaves the words
 * in sight, they go.
 */
export function pairPosition(
  line: ClickedLine,
  x: number,
  popup: Size,
  menu: Size,
  window: PairWindow,
): PairPlace {
  const gap = EDGE_GAP_PX;
  const foot = window.height - gap;
  const popupAndGap = popup.height + gap;

  const at = (menuTop: number, maxHeight: number, left = x, popupTop = menuTop - popupAndGap) => ({
    popup: popupPlace(line, left, popupTop, popup, window),
    menu: { left: clamp(left, menu.width, window.width), top: menuTop, maxHeight },
  });
  /** The menu ends at `end`, as tall as it is or as the room under the popup lets it be. */
  const endingAt = (end: number, left = x) => {
    const room = end - window.top - popupAndGap;
    const height = Math.min(menu.height, room);
    return { room, place: at(end - height, height, left) };
  };

  const under = line.bottom + gap;
  const right = line.right + gap;
  const left = line.left - gap - menu.width;
  const besideLeft = right + menu.width <= window.width - gap ? right : left;
  const beside = endingAt(foot, besideLeft);

  const places = [
    placeAboveLine(line, x, popup, window) && {
      room: foot - under,
      place: at(under, foot - under, x, line.top - popupAndGap),
    },
    {
      room: foot - under - popupAndGap,
      place: at(under + popupAndGap, foot - under - popupAndGap),
    },
    endingAt(line.top - gap),
    besideLeft >= gap && beside.place.menu.top - gap <= line.top && beside,
  ].filter((p) => !!p);
  const whole = places.find(({ room }) => room >= menu.height);
  const found = whole ?? places.find(({ room }) => room >= MIN_SCROLLING_MENU_PX);
  if (found) return found.place;

  const height = Math.max(MIN_LIST_PX, Math.min(menu.height, foot - window.top - popupAndGap));
  const highest = Math.min(line.top, foot - height) - popupAndGap;
  return at(Math.max(window.top, highest) + popupAndGap, height);
}
