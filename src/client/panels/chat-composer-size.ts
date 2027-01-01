/** How tall the chat's message box is, and when it scrolls. */

/** The box grows with its content up to this many lines, then scrolls. */
export const COMPOSER_MAX_LINES = 8;
/**
 * Mirrors `--tandem-ui-leading` (index.html), `.chat-textarea`'s line-height.
 * Only read if that declaration ever disappears: see `sizeComposer()`.
 */
const COMPOSER_FALLBACK_LEADING = 1.4;

/**
 * Size the textarea to its content so a two-line draft doesn't get a scrollbar
 * inside a one-line pill. Returns whether it holds more than one line, for the
 * corner radius: a pill's on a tall box renders as two half-circles. `null` for
 * a hidden panel (PanelSlot uses display:none), which reports zero metrics; the
 * caller sizes it again when it shows.
 */
export function sizeComposer(el: HTMLTextAreaElement): boolean | null {
  if (el.clientWidth === 0) return null;

  const cs = getComputedStyle(el);
  // `.chat-textarea` sets a unitless line-height so this resolves to px. The
  // fallback keeps the cap finite if that declaration ever goes away — `normal`
  // parses to NaN, and a NaN max lets the box grow without bound.
  const lineHeight =
    Number.parseFloat(cs.lineHeight) || Number.parseFloat(cs.fontSize) * COMPOSER_FALLBACK_LEADING;
  const borders = Number.parseFloat(cs.borderTopWidth) + Number.parseFloat(cs.borderBottomWidth);
  const padding = Number.parseFloat(cs.paddingTop) + Number.parseFloat(cs.paddingBottom);
  // Ceil the text block: browsers round scrollHeight up to an integer, so a
  // fractional cap (13px x 1.4 x 8 = 145.6) reads as overflowing at exactly
  // COMPOSER_MAX_LINES and clips the last line by a pixel.
  const maxHeight = Math.ceil(lineHeight * COMPOSER_MAX_LINES) + padding + borders;

  // scrollHeight is content + padding (border-box excludes the border), so add
  // the borders back before comparing against a border-box height. Measured from
  // 0, not `auto`: WebKit on Linux adds a scrollbar's height to an `auto` one, so
  // one line there measured as two. Without its own scrollbar, which would narrow
  // the text; and with its row held, or the messages above scroll up to fill it.
  const row = el.parentElement as HTMLElement;
  row.style.minHeight = `${row.offsetHeight}px`;
  el.style.overflowY = "hidden";
  el.style.height = "0px";
  const needed = el.scrollHeight + borders;
  el.style.height = `${Math.min(needed, maxHeight)}px`;
  row.style.minHeight = "";
  syncComposerOverflow(el);
  // Half a line over, because the box's own min-height can be more than one line.
  return needed > 1.5 * lineHeight + padding + borders;
}

/**
 * Scroll only while the box is shorter than its text, because the alternative is
 * text nobody can reach: past COMPOSER_MAX_LINES, or where a theme lets a low
 * panel squeeze the box. Asked without the scrollbar, which would narrow the text and
 * so keep itself. Fractional zoom can leave the two a pixel apart.
 */
export function syncComposerOverflow(el: HTMLTextAreaElement): void {
  el.style.overflowY = "hidden";
  if (el.scrollHeight > el.clientHeight + 1) el.style.overflowY = "auto";
}
