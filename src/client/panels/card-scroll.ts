/** Kept between a card and the list's edge, past the list's fade. */
const CLEARANCE_PX = 24;

/**
 * Scroll `container`, by the least that shows `card`. Not `scrollIntoView`: that
 * also scrolls every ancestor that can be scrolled, and the rail clips a panel
 * which may still be sliding in. A card taller than the list shows its top.
 */
export function scrollCardIntoList(
  container: HTMLElement,
  card: HTMLElement,
  behavior: ScrollBehavior,
): void {
  const box = card.getBoundingClientRect();
  const view = container.getBoundingClientRect();
  const above = box.top - CLEARANCE_PX - view.top;
  const below = box.bottom + CLEARANCE_PX - view.bottom;
  if (above >= 0 && below <= 0) return;
  container.scrollBy({ top: above < 0 ? above : Math.min(above, below), behavior });
}
