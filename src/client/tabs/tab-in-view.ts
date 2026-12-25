import { tick } from "svelte";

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

/**
 * Run `reveal` once a new tab has its full width. Svelte fires `introend` with
 * the opening animation still applied, which holds the tab at almost no width,
 * and takes it off right after.
 */
export function afterIntro(reveal: () => void): void {
  void tick().then(reveal);
}
