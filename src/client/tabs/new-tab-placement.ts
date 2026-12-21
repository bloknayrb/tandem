const MAX_MENU_WIDTH = 460;
const VIEWPORT_MARGIN = 8;

/** Grow toward the document in Console when there is space beside the outline. */
export function newTabMenuOpensRight(
  { left, right }: Pick<DOMRect, "left" | "right">,
  viewportWidth: number,
  preferRight: boolean,
): boolean {
  const width = Math.min(MAX_MENU_WIDTH, viewportWidth - 2 * VIEWPORT_MARGIN);
  const fitsRight = left + width <= viewportWidth - VIEWPORT_MARGIN;
  if (preferRight && fitsRight) return true;
  if (right - width >= VIEWPORT_MARGIN) return false;
  if (fitsRight) return true;
  return viewportWidth - left > right;
}
