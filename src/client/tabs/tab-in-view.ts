/**
 * Whether any of a tab showed while its strip was `width` wide. When the strip
 * narrows, a tab that showed is kept in view; one the user scrolled away from
 * by hand is left alone.
 */
export function tabShowedAt(
  strip: Element,
  tab: Element | null | undefined,
  width: number,
): boolean {
  if (!tab) return false;
  const start = strip.getBoundingClientRect().left;
  const { left, right } = tab.getBoundingClientRect();
  return left < start + width && right > start;
}
