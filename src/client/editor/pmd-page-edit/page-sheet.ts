/**
 * The page-editing plugin's stylesheets' text (ADR-063 rules 1 and 9; plan
 * step 4 §4): one base sheet of static rules, and per page one sheet holding
 * every measured length of the blocks on it. Every declaration comes from
 * `src/shared/pmd/page-css.ts`, so rule 9's allowlist covers all of it.
 *
 * Pure text: the plugin hands it to a constructable stylesheet's
 * `replaceSync`, written before the decorations naming its classes are
 * dispatched, so no frame paints a class without its rule.
 */
import {
  blockCss,
  breakCss,
  cssRule,
  gapCss,
  marginCss,
  markCss,
  runCss,
  zeroCss,
} from "../../../shared/pmd/page-css.js";
import type { ModelRun } from "../../../shared/pmd/page-model.js";
import { blockClass, PE_MARK, PE_ZERO, runClass } from "./decoration-specs.js";

/** The rules every page shares: a gap's other characters and the baseline mark. */
export function baseSheetText(): string {
  return [cssRule("zero", PE_ZERO, zeroCss()), cssRule("mark", PE_MARK, markCss())].join("\n");
}

/** One paired block's measured lengths, in CSS px, by piece id. */
export interface BlockLengths {
  prefix: string;
  runs: readonly ModelRun[];
  /** Per run, its face's generated family (`PMD_FACE_FAMILY`). */
  families: readonly string[];
  /** The block's margin-top. */
  top: number;
  /** Gap id → letter-spacing on the gap's first character. */
  gaps: ReadonlyMap<string, number>;
  /** Margin id → margin-inline-start (a line's x, or a split word's gap). */
  margins: ReadonlyMap<string, number>;
  /** Break id → the spacer's height. */
  breaks: ReadonlyMap<string, number>;
}

/** A page's sheet: every rule of every block on it. Throws on any unchecked value. */
export function pageSheetText(blocks: readonly BlockLengths[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.families.length !== b.runs.length) throw new RangeError("a family per run");
    out.push(cssRule("block", blockClass(b.prefix), blockCss(b.top)));
    b.runs.forEach((r, i) => {
      out.push(cssRule("run", runClass(b.prefix, i), runCss(r, b.families[i])));
    });
    for (const [id, v] of b.gaps) out.push(cssRule("gap", id, gapCss(v)));
    for (const [id, v] of b.margins) out.push(cssRule("margin", id, marginCss(v)));
    for (const [id, v] of b.breaks) out.push(cssRule("break", id, breakCss(v)));
  }
  return out.join("\n");
}
