/**
 * What a finished drawing may hold. Mermaid bounds its own work, but not what the
 * browser then has to paint, which nothing can stop: dashes of 0.001 in a source of
 * 983 characters kept Chromium from painting the window for 88 seconds.
 */

export const TOO_LARGE = "This diagram is too large to draw.";

const MAX_SIDE = 20_000;
const DASHES = /stroke-dasharray\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
/**
 * Mermaid writes attributes from a list of its own, and next to no CSS. CSS has too many
 * ways to say a thing (escapes, comments, animations) to be read here, so any other is refused.
 * In a label `<` and `"` are escaped, so these are never a label's words.
 */
const CSS =
  /<(?:style|foreignObject)\b|\sstyle="(?!(?:max-width:[\d.]+px|mix-blend-mode:multiply)?;?")/i;
const ANIMATION = /<(animate(?:Motion|Transform)?|set)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1\s*>)/gi;

/** Whether one dash and its gap are together at least a pixel long. */
function longEnough(pattern: string): boolean {
  const value = pattern.trim();
  if (value === "" || value === "none") return true;
  const lengths = value.split(/[\s,]+/);
  if (!lengths.every((l) => /^\d*\.?\d+(?:px)?$/.test(l))) return false;
  const period = lengths.reduce((sum, l) => sum + Number.parseFloat(l), 0);
  // All zero means a line without dashes. An odd number of lengths is used twice over.
  return period === 0 || period >= lengths.length / 2;
}

export function gateSvg(
  svg: string,
  width: number,
  height: number,
): { svg: string } | { error: string } {
  if (!(width > 0 && height > 0)) return { error: "There is nothing to draw." };
  if (width > MAX_SIDE || height > MAX_SIDE) return { error: TOO_LARGE };
  // It would run for as long as the document is open. First, so that what is read below is what is drawn.
  const still = svg.replace(ANIMATION, "");
  // A picture written into the source gets through `stricter`.
  if (/<image\b/i.test(still)) return { error: "Tandem does not draw pictures inside a diagram." };
  if (CSS.test(still)) return { error: "Tandem does not draw the styles in this diagram." };
  for (const [, double, single] of still.matchAll(DASHES)) {
    if (!longEnough(double ?? single ?? "")) {
      return { error: "The dashes in this diagram are too fine to draw." };
    }
  }
  return { svg: still };
}
