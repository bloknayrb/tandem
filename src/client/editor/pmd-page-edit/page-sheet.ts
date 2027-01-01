/**
 * The page-editing plugin's stylesheets' text (ADR-063 rules 1 and 9; plan
 * step 4 §4): one base sheet of static rules, and per page one sheet holding
 * every measured length of the blocks on it. Every declaration here comes
 * from `src/shared/pmd/page-css.ts`, so rule 9's allowlist covers all of it.
 * The plugin's `MODE_CSS` resets, written beside it, are the exception: a test
 * holds them to a short named list of properties.
 *
 * Pure text: the plugin hands it to a constructable stylesheet's
 * `replaceSync`, written before the decorations naming its classes are
 * dispatched, so no frame paints a class without its rule.
 */
import {
  blockCss,
  type ChildSelector,
  childRule,
  collapsedCss,
  columnCss,
  cssRule,
  faceCss,
  flowCss,
  gapCss,
  marginCss,
  markCss,
  runColourCss,
  runCss,
  textPitchCss,
  zeroCss,
} from "../../../shared/pmd/page-css.js";
import type { ModelRun } from "../../../shared/pmd/page-model.js";
import { type BlockIds, type IdSource, prefixOf } from "./block-ids.js";
import { PE_BREAK, PE_FLOW, PE_FREE, PE_MARK, PE_ZERO, runClass } from "./decoration-specs.js";
import type { FlowLengths } from "./flow-lengths.js";

/**
 * A paired block holds spacers; so does a flowing one (line 0's, at its last
 * height, placing it where its first line was), which `MARKED` tells apart.
 */
export const HOLDS_SPACERS: ChildSelector = { classes: [], has: [PE_BREAK] };
/** The blocks marked by a node decoration of their own, and widgets. */
export const MARKED: ChildSelector = { classes: [PE_FLOW, PE_FREE, "ProseMirror-widget"], has: [] };
/** Paired or flowing: the blocks whose text the page draws. */
export const DRAWN: { is: ChildSelector; not: ChildSelector } = {
  is: { classes: [PE_FLOW], has: [PE_BREAK] },
  not: { classes: [PE_FREE, "ProseMirror-widget"], has: [] },
};
/** Paired. */
export const PAIRED: { is: ChildSelector; not: ChildSelector } = { is: HOLDS_SPACERS, not: MARKED };
/**
 * Collapsed: every top-level block that is none of paired, flowing, free or
 * a widget. It carries no decoration, so a collapsed block costs ProseMirror
 * nothing (a block the mode left unmarked by mistake would hide, not show).
 */
export const COLLAPSED: { not: ChildSelector } = {
  not: { classes: MARKED.classes, has: [PE_BREAK] },
};

/**
 * The rules every page shares: a gap's other characters, the baseline mark,
 * a collapsed block, and every paired block's own rule (neither carries a
 * class, PR 4.5).
 */
export function baseSheetText(): string {
  return [
    cssRule("zero", PE_ZERO, zeroCss(), PE_ON),
    cssRule("mark", PE_MARK, markCss(), PE_ON),
    childRule("collapsed", PE_ON, COLLAPSED, collapsedCss()),
    childRule("block", PE_ON, PAIRED, blockCss()),
  ].join("\n");
}

/** One paired block's measured lengths, in CSS px, by piece id. */
export interface BlockLengths {
  prefix: string;
  runs: readonly ModelRun[];
  /** Per run, its face's generated family (`PMD_FACE_FAMILY`). */
  families: readonly string[];
  /** Gap id → letter-spacing on the gap's first character. */
  gaps: ReadonlyMap<string, number>;
  /** Margin id → margin-inline-start (a line's x, or a split word's gap). */
  margins: ReadonlyMap<string, number>;
  /** Where it goes once it flows (`-f`), and a new block after it (`-c`). */
  flow?: FlowLengths;
  /** Its main run (`mainRun`): the face a typed block after it takes (`-t`). 0 when unset. */
  main?: number;
}

/**
 * The first run of the face holding most of a block's characters, by its
 * words; the first such face on a tie. A block typed after it shows in that
 * face until the next layout: the most common one, so seldom a bold or
 * italic one. Counted by face (face, size, features), not by run: each wire
 * run is one line, so a plain face over several lines is several runs
 * (PR 3025 review 2, finding 1).
 */
export function mainRun(model: {
  runs: readonly Pick<ModelRun, "face" | "size" | "features">[];
  lines: readonly { words: readonly { from: number; to: number; run: number }[] }[];
}): number {
  const count = new Map<string, { n: number; first: number }>();
  for (const l of model.lines)
    for (const w of l.words) {
      // A word whose run the model lacks names no face (PR 3025 review 6).
      const r = model.runs[w.run];
      if (!r) continue;
      const key = `${r.face}|${r.size}|${JSON.stringify(r.features)}`;
      const c = count.get(key);
      if (c) {
        c.n += w.to - w.from;
        c.first = Math.min(c.first, w.run);
      } else count.set(key, { n: w.to - w.from, first: w.run });
    }
  let best = 0;
  let most = -1;
  for (const { n, first } of [...count.values()].sort((a, z) => a.first - z.first))
    if (n > most) {
      best = first;
      most = n;
    }
  return best;
}

/** A flowing block's class (`flowCss`): on the block that gives it its spacer. */
export function flowClass(prefix: string): string {
  return `${prefix}-f`;
}

/** The column class a free textblock takes from the drawn block before it (`columnCss`). */
export function columnClass(prefix: string): string {
  return `${prefix}-c`;
}

/**
 * The face and line pitch a free textblock with text takes from the drawn
 * block before it (Windows fault 2, 2027-01-01): a paragraph made by Enter
 * shows in the page's face, not the editor's, until the next layout. Never
 * on an empty one, whose height at apply must stay the editor's.
 */
export function textClass(prefix: string): string {
  return `${prefix}-t`;
}

/**
 * A block's kind for `textClass`: its node type, and a heading's level. A
 * free block takes the face only from a drawn block of its own kind, and
 * `blockKeys` keys it by that, so it is built again when the kind changes.
 */
export function kindOf(node: { type: { name: string }; attrs: Record<string, unknown> }): string {
  return `${node.type.name}:${node.attrs.level ?? ""}`;
}

/** The class on the editor's root in the mode (`plugin.ts` sets it), scoping every rule. */
export const PE_ON = "pmd-pe-on";

/** A page's sheet: every rule of every block on it. Throws on any unchecked value. */
export function pageSheetText(blocks: readonly BlockLengths[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.families.length !== b.runs.length) throw new RangeError("a family per run");
    b.runs.forEach((r, i) => {
      out.push(cssRule("run", runClass(b.prefix, i), runCss(r, b.families[i]), PE_ON));
    });
    for (const [id, v] of b.gaps) out.push(cssRule("gap", id, gapCss(v), PE_ON));
    for (const [id, v] of b.margins) out.push(cssRule("margin", id, marginCss(v), PE_ON));
    if (b.flow) {
      out.push(cssRule("flow", flowClass(b.prefix), flowCss(b.flow), PE_ON));
      out.push(cssRule("flow", columnClass(b.prefix), columnCss(b.flow), PE_ON));
      const main = b.main ?? 0;
      if (main < b.runs.length) {
        out.push(
          cssRule("run", textClass(b.prefix), faceCss(b.runs[main], b.families[main]), PE_ON),
        );
        out.push(cssRule("flow", textClass(b.prefix), textPitchCss(b.flow), PE_ON));
      }
    }
  }
  return out.join("\n");
}

/**
 * The run rules of the blocks that were paired at apply time and flow the
 * browser's way since an edit: their fonts, no lengths.
 */
export function flowSheetText(
  blocks: readonly { prefix: string; runs: readonly ModelRun[]; families: readonly string[] }[],
): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.families.length !== b.runs.length) throw new RangeError("a family per run");
    b.runs.forEach((r, i) => {
      out.push(cssRule("run", runClass(b.prefix, i), runCss(r, b.families[i]), PE_ON));
    });
  }
  return out.join("\n");
}

interface ColourBlock {
  prefix: string;
  runs: readonly ModelRun[];
  drawn: boolean;
  /** The block's first page: its colours go in that page's sheet. */
  page: number;
}

/**
 * The blocks of a layout (paired, or flowing in their runs) for
 * `colourSheetText`: drawn when every page its dispatch model touches is
 * drawn, and for a block flowing now (`flowing`: unpaired since, so it may
 * have grown), the page after them.
 */
function colourBlocks(
  layout: IdSource & { ids?: BlockIds },
  families: ReadonlyMap<number, unknown>,
  flowing: ReadonlySet<string>,
  drawn: (page: number) => boolean,
  count: number,
): ColourBlock[] {
  const out: ColourBlock[] = [];
  for (const [ordinal, model] of layout.models) {
    const prefix = prefixOf(layout, ordinal);
    if (!model || !families.has(ordinal) || prefix === null) continue;
    const pages = model.lines.map((l) => l.page);
    const next = Math.max(...pages) + 1;
    if (flowing.has(prefix) && next < count) pages.push(next);
    out.push({ prefix, runs: model.runs, drawn: pages.every(drawn), page: pages[0] ?? 0 });
  }
  return out;
}

/**
 * Every run's colour, adopted after the page and flow sheets (plan 4.4 §3,
 * "black ink"): the file's colour for a block whose every page is drawn,
 * else black with the run's alpha. Only `color` changes, so nothing moves.
 */
export function colourSheetText(
  blocks: readonly { prefix: string; runs: readonly ModelRun[]; drawn: boolean }[],
): string {
  const out: string[] = [];
  for (const b of blocks)
    b.runs.forEach((r, i) => {
      out.push(cssRule("run", runClass(b.prefix, i), runColourCss(r, b.drawn), PE_ON));
    });
  return out.join("\n");
}

/** The colour sheet for a layout and the pages drawn so far (`colourBlocks`). */
export function layoutColours(...args: Parameters<typeof colourBlocks>): string {
  return colourSheetText(colourBlocks(...args));
}

/**
 * The same rules split by each block's first page, one sheet's text per
 * page: a drawing arriving, or a block starting to flow, rewrites only the
 * sheets of the pages whose blocks it changes, not one sheet of every run
 * (replacing a sheet restyles every element it may match).
 */
export function layoutColoursByPage(...args: Parameters<typeof colourBlocks>): Map<number, string> {
  const byPage = new Map<number, ColourBlock[]>();
  for (const b of colourBlocks(...args)) {
    const list = byPage.get(b.page);
    if (list) list.push(b);
    else byPage.set(b.page, [b]);
  }
  const out = new Map<number, string>();
  for (const [page, blocks] of [...byPage].sort(([a], [z]) => a - z))
    out.set(page, colourSheetText(blocks));
  return out;
}
