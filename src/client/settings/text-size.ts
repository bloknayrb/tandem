/**
 * The editor's text size: three named sizes, and the steps between and beyond
 * them that the larger/smaller controls walk.
 *
 * Two saved fields. `textSize` is always a named size, so an older Tandem reading
 * the same settings still finds one it knows; `textSizePx` is a step that isn't
 * a named size, and wins while it is set.
 */

export const TEXT_SIZES = ["s", "m", "l"] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

/** User-facing names, shared by Settings and the Display menu. */
export const TEXT_SIZE_LABEL: Readonly<Record<TextSize, string>> = {
  s: "Small",
  m: "Medium",
  l: "Large",
};

export const TEXT_SIZE_PX: Readonly<Record<TextSize, number>> = { s: 14, m: 16, l: 18 };

export const TEXT_SIZE_STEPS: readonly number[] = [12, 13, 14, 15, 16, 18, 20, 22, 24, 28];

export type TextSizeChange = "larger" | "smaller";

/** Part of `TandemSettings`. */
export interface TextSizeSettings {
  textSize: TextSize;
  textSizePx: number | null;
}

/** The size on screen. */
export function textPx(s: TextSizeSettings): number {
  return s.textSizePx ?? TEXT_SIZE_PX[s.textSize];
}

/** The named size this is, or null for a step between or beyond them. */
export function namedTextSize(px: number): TextSize | null {
  return TEXT_SIZES.find((size) => TEXT_SIZE_PX[size] === px) ?? null;
}

export function textSizeLabel(px: number): string {
  const named = namedTextSize(px);
  return named ? TEXT_SIZE_LABEL[named] : `${px} px`;
}

/** What to save for one step up or down, or null at the end of the range. */
export function textSizeStep(px: number, change: TextSizeChange): Partial<TextSizeSettings> | null {
  const next =
    change === "larger"
      ? TEXT_SIZE_STEPS.find((step) => step > px)
      : TEXT_SIZE_STEPS.filter((step) => step < px).at(-1);
  if (next === undefined) return null;
  const named = namedTextSize(next);
  return named ? { textSize: named, textSizePx: null } : { textSizePx: next };
}

/** A saved step. Anything else, a named size's pixels included, falls back to the named size. */
export function parseTextSizePx(raw: unknown): number | null {
  if (typeof raw !== "number" || !TEXT_SIZE_STEPS.includes(raw)) return null;
  return namedTextSize(raw) === null ? raw : null;
}

/** The step after an update: picking a named size replaces it. */
export function mergedTextSizePx(
  prev: TextSizeSettings,
  partial: Partial<TextSizeSettings>,
): number | null {
  if (partial.textSizePx !== undefined) return parseTextSizePx(partial.textSizePx);
  return partial.textSize === undefined ? parseTextSizePx(prev.textSizePx) : null;
}
