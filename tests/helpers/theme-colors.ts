import { readFileSync } from "node:fs";
import { join } from "node:path";
import postcss from "postcss";
import { styleBlocks } from "./css-source";

/**
 * The colors of every theme, read from `index.html`'s inline `<style>` (emitted verbatim,
 * so its text is the shipped truth), and their contrast. It understands exactly what the
 * tokens are written in (`oklch(L C h)`, `#rrggbb`, `var(--x)`, and
 * `color-mix(in srgb, A p%, B)`) and THROWS on anything else, so a token rewritten
 * into a form it cannot read fails its test instead of being skipped.
 *
 * OKLCH to sRGB is Björn Ottosson's matrices, each channel clipped to [0, 1]
 * after gamma encoding (what a browser does for an out-of-gamut color, to
 * within its gamut-mapping refinements). WCAG 2.x relative luminance and ratio.
 */

const ROOT = join(import.meta.dirname, "..", "..");
export const INDEX_HTML = readFileSync(join(ROOT, "index.html"), "utf-8");

// ---------------------------------------------------------------------------
// Token blocks
// ---------------------------------------------------------------------------

type Block = Map<string, string>;

/** Console's second color set, which overrides the console block. */
const SLATE = '[data-console-colors="slate"]:where([data-theme="console"])';

function themeBlocks(): { root: Block; dark: Block; warm: Block; console: Block; slate: Block } {
  const ast = postcss.parse(styleBlocks(join(ROOT, "index.html")));
  const wanted: Record<string, Block | undefined> = {
    ":root": undefined,
    '[data-theme="dark"]': undefined,
    '[data-theme="warm"]': undefined,
    '[data-theme="console"]': undefined,
    [SLATE]: undefined,
  };
  ast.walkRules((rule) => {
    // Top-level rules only: the forced-colors block's `:root, [data-theme="dark"]`
    // sits inside @media and must not be read as a theme.
    if (rule.parent?.type !== "root") return;
    if (!(rule.selector in wanted)) return;
    if (wanted[rule.selector])
      throw new Error(`two top-level ${rule.selector} blocks in index.html`);
    const block: Block = new Map();
    rule.walkDecls((d) => {
      if (d.prop.startsWith("--")) block.set(d.prop, d.value.trim());
    });
    wanted[rule.selector] = block;
  });
  const root = wanted[":root"];
  const dark = wanted['[data-theme="dark"]'];
  const warm = wanted['[data-theme="warm"]'];
  const consoleBlock = wanted['[data-theme="console"]'];
  const slate = wanted[SLATE];
  if (!root || !dark || !warm || !consoleBlock || !slate)
    throw new Error("index.html is missing a :root, dark, warm, console or slate block");
  return { root, dark, warm, console: consoleBlock, slate };
}

export const BLOCKS = themeBlocks();
const THEMES = {
  light: [BLOCKS.root],
  // The dark and warm blocks override :root; anything they omit inherits it.
  dark: [BLOCKS.dark, BLOCKS.root],
  warm: [BLOCKS.warm, BLOCKS.root],
  console: [BLOCKS.console, BLOCKS.root],
  slate: [BLOCKS.slate, BLOCKS.console, BLOCKS.root],
} as const;
export type Theme = keyof typeof THEMES;

// ---------------------------------------------------------------------------
// Colour maths
// ---------------------------------------------------------------------------

export type Rgb = [number, number, number]; // gamma-encoded sRGB, 0..1

const clip = (x: number) => Math.min(1, Math.max(0, x));
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export function oklchToSrgb(L: number, C: number, hDeg: number): Rgb {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => clip(toGamma(v))) as Rgb;
}

function luminance(c: Rgb): number {
  const [r, g, b] = c.map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `color-mix(in srgb, A p%, B)`: a straight mix of the gamma-encoded channels. */
export const mixSrgb = (a: Rgb, p: number, b: Rgb): Rgb =>
  a.map((v, i) => v * p + b[i] * (1 - p)) as Rgb;

// ---------------------------------------------------------------------------
// Resolver — throws on anything it does not understand
// ---------------------------------------------------------------------------

/** The user's accent hue (Settings → Appearance, a 0–360 slider written to
 *  `--tandem-accent-h` on `<html>`), when a check sweeps it; null reads the
 *  stylesheet's own default. */
let accentHueOverride: number | null = null;

/** The worst of `ratio` at every hue the slider can set. */
export function worstHue(ratio: () => number): { ratio: number; hue: number } {
  let worst = { ratio: Number.POSITIVE_INFINITY, hue: -1 };
  try {
    for (let hue = 0; hue <= 360; hue++) {
      accentHueOverride = hue;
      const now = ratio();
      if (now < worst.ratio) worst = { ratio: now, hue };
    }
  } finally {
    accentHueOverride = null;
  }
  return worst;
}

function lookup(theme: Theme, name: string): string {
  if (name === "--tandem-accent-h" && accentHueOverride !== null) return `${accentHueOverride}deg`;
  for (const block of THEMES[theme]) {
    const v = block.get(name);
    if (v !== undefined) return v;
  }
  throw new Error(`${name} is not declared for the ${theme} theme`);
}

/** Substitute every `var(--x)` inside a value (for hue vars inside `oklch()`). */
function substitute(theme: Theme, value: string, depth = 0): string {
  if (depth > 8) throw new Error(`var() cycle resolving ${value}`);
  const next = value.replace(/var\((--[a-z0-9-]+)\)/g, (_m, n: string) => lookup(theme, n));
  return next === value ? value : substitute(theme, next, depth + 1);
}

export function parseColor(theme: Theme, raw: string): Rgb {
  const value = substitute(theme, raw).trim();
  let m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*\)$/.exec(value);
  if (m) return oklchToSrgb(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^#([0-9a-f]{6})$/i.exec(value);
  if (m) return [0, 2, 4].map((i) => Number.parseInt(m![1].slice(i, i + 2), 16) / 255) as Rgb;
  m = /^color-mix\(\s*in srgb\s*,\s*(.+?)\s+([\d.]+)%\s*,\s*(.+)\)$/.exec(value);
  if (m) return mixSrgb(parseColor(theme, m[1]), Number(m[2]) / 100, parseColor(theme, m[3]));
  throw new Error(`cannot parse colour value "${raw}" (resolved "${value}") for ${theme}`);
}

export const token = (theme: Theme, name: string): Rgb => parseColor(theme, lookup(theme, name));

export const THEME_NAMES: Theme[] = ["light", "warm", "dark", "console", "slate"];
