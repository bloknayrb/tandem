import type { KatexOptions } from "katex";

/**
 * Draws LaTeX with KaTeX, which is loaded the first time a document needs it.
 *
 * The source comes from any file the user opens, so it is bounded before KaTeX
 * sees it. KaTeX's own `maxExpand` does not stop a document that defines
 * macros: 1.2 KB of `\def`s froze the window for 5 seconds. Such a formula is
 * shown as its source, with the reason.
 */

export type MathDrawing = { el: HTMLElement } | { error: string };

const MAX_SOURCE = 10_000;
const MAX_CELLS = 2_000;
const MAX_DEPTH = 100;
const DEFINES =
  /\\(?:def|gdef|edef|xdef|let|futurelet|global|long|newcommand|renewcommand|providecommand)(?![A-Za-z])/;

/** Why `source` is not given to KaTeX, or null when it may be. */
export function refuseMath(source: string): string | null {
  if (source.length > MAX_SOURCE) return "This formula is too long to draw.";
  if (DEFINES.test(source)) return "Tandem does not draw formulas that define macros.";
  let cells = 0;
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") {
      if (source[i + 1] === "\\") cells++;
      else if (/^(?:left|begin)(?![A-Za-z])/.test(source.slice(i + 1, i + 7))) depth++;
      else if (/^(?:right|end)(?![A-Za-z])/.test(source.slice(i + 1, i + 7))) depth--;
      i++;
    } else if (ch === "&") cells++;
    else if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (depth > MAX_DEPTH) return "This formula is nested too deeply to draw.";
  }
  return cells > MAX_CELLS ? "This formula has too many cells to draw." : null;
}

export type Katex = { render: (tex: string, el: HTMLElement, options?: KatexOptions) => void };

let loaded: Promise<Katex> | null = null;

/** KaTeX, its stylesheet and (when a glyph is drawn) its fonts, from Tandem's own files. */
export function loadKatex(): Promise<Katex> {
  loaded ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")])
    .then(([m]) => m.default)
    .catch((err: unknown) => {
      // A later document may try again.
      loaded = null;
      throw err;
    });
  return loaded;
}

// The browser lays the MathML out in time cubic in its depth: 400 `\tiny` froze the
// window for a second, 830 for ten. They nest with no brace for `refuseMath` to count.
const MAX_DRAWN_DEPTH = 100;
const MAX_DRAWN_ELEMENTS = 30_000;
// All of the drawing, for the braces `refuseMath` miscounts (in a comment or a `\\verb`).
// 99 nested fractions, the most it lets through, make 698.
const MAX_DRAWN_HTML_DEPTH = 800;

function deeperThan(limit: number, from: Element[]): boolean {
  let level = from;
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > limit) return true;
    level = level.flatMap((e) => [...e.children]);
  }
  return false;
}

function tooBig(el: HTMLElement): { error: string } | null {
  if (el.getElementsByTagName("*").length > MAX_DRAWN_ELEMENTS)
    return { error: "This formula is too long to draw." };
  return deeperThan(MAX_DRAWN_HTML_DEPTH, [el]) ||
    deeperThan(MAX_DRAWN_DEPTH, [...el.querySelectorAll("math")])
    ? { error: "This formula is nested too deeply to draw." }
    : null;
}

export function drawMath(katex: Katex, source: string, display: boolean): MathDrawing {
  const refused = refuseMath(source);
  if (refused) return { error: refused };
  const el = document.createElement("span");
  try {
    katex.render(source, el, {
      displayMode: display,
      throwOnError: true,
      strict: "ignore",
      trust: false,
      // Sizes a document names, in em: `\rule{5000em}{5000em}` is not a formula.
      maxSize: 50,
    });
    return tooBig(el) ?? { el };
  } catch (err) {
    // Not only ParseError: deep nesting overflows the stack.
    const why = err instanceof Error ? err.message : String(err);
    return { error: why.replace(/^KaTeX parse error: /, "") };
  }
}
