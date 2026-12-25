interface Size {
  width: number;
  height: number;
}

/** Keeps a menu this far from the window's edges. */
export const EDGE_GAP_PX = 8;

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
