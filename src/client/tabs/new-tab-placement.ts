const MAX_MENU_WIDTH = 460;
const VIEWPORT_MARGIN = 8;

export interface NewTabMenuPlacement {
  /** Grow right from the + button instead of left. */
  right: boolean;
  /** Sideways nudge in px that keeps the open menu inside the window. */
  shift: number;
}

/**
 * Where the new-tab menu opens. It grows left from the + unless only the right
 * has room; `preferRight` (Console) tries the document side first. In a window
 * too narrow for either side it takes the roomier one and is nudged back in.
 */
export function placeNewTabMenu(
  { left, right }: Pick<DOMRect, "left" | "right">,
  viewportWidth: number,
  preferRight: boolean,
): NewTabMenuPlacement {
  const width = Math.min(MAX_MENU_WIDTH, viewportWidth - 2 * VIEWPORT_MARGIN);
  const overRight = left + width - (viewportWidth - VIEWPORT_MARGIN);
  const overLeft = VIEWPORT_MARGIN - (right - width);
  if (preferRight && overRight <= 0) return { right: true, shift: 0 };
  if (overLeft <= 0) return { right: false, shift: 0 };
  if (overRight <= 0) return { right: true, shift: 0 };
  return overRight < overLeft
    ? { right: true, shift: -overRight }
    : { right: false, shift: overLeft };
}
