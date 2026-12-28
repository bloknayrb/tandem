/**
 * What the page-editing plugin decorates a paired block with (ADR-063 rules
 * 1 and 9; page-editing plan step 4, PR 4.2): the layout model's pieces turned
 * into decoration specs at document positions, each naming only classes.
 *
 * Pure, no ProseMirror: `decorations.ts` turns the specs into `Decoration`s,
 * and the unit suite pins them here. Every length a class stands for lives in
 * the plugin's per-page stylesheet (`page-sheet.ts`), built through
 * `src/shared/pmd/page-css.ts`, so a read-back pass rewrites a sheet and never
 * dispatches a transaction. Ids are the pairing's prefix plus the piece's own
 * suffix, so a new layout of the same pairing keeps its classes.
 */
import type { CssKind } from "../../../shared/pmd/page-css.js";
import { type ModelBlock, type Piece, pieces } from "../../../shared/pmd/page-model.js";

/** Static classes, one rule each in the plugin's base sheet. */
export const PE_BLOCK = "pmd-pe-block";
export const PE_RUN = "pmd-pe-run";
export const PE_ZERO = "pmd-pe-z";
export const PE_BREAK = "pmd-pe-brk";
export const PE_MARK = "pmd-pe-mark";
export const PE_COLLAPSED = "pmd-pe-collapsed";

export type DecorationSpec =
  /** A node decoration over the whole paired block. */
  | { type: "node"; from: number; to: number; classes: string[]; kind: CssKind }
  /**
   * An inline decoration; `inclusiveEnd` keeps a run's style on text typed at
   * its end, and `inclusiveStart` (a block's first run) on text typed at its
   * start, so that text takes the run's face and colour, not the mode's black. `lang` (a run's, checked by `blockModel`) is its one attribute
   * besides the class: a language is not CSS (ADR-063 rule 9).
   */
  | {
      type: "inline";
      from: number;
      to: number;
      classes: string[];
      kind: CssKind;
      inclusiveEnd: boolean;
      inclusiveStart?: boolean;
      lang?: string;
    }
  /** A widget, drawn as an `aria-hidden` element with these classes. */
  | {
      type: "widget";
      at: number;
      side: number;
      key: string;
      element: "div" | "span";
      classes: string[];
      kind: CssKind;
    };

/** A pairing's class prefix: stable for one (layout pairing) slot, valid as a CSS class. */
export function pairingPrefix(slot: number): string {
  if (!Number.isInteger(slot) || slot < 0) throw new RangeError("bad slot");
  return `pe${slot}`;
}

export function runClass(prefix: string, run: number): string {
  return `${prefix}-r${run}`;
}

export function blockClass(prefix: string): string {
  return `${prefix}-b`;
}

/**
 * The specs for one paired block whose node starts at document position
 * `nodePos` (its text at `nodePos + 1`, as `textOfNode` counts it) and is
 * `nodeSize` long.
 */
export function blockSpecs(
  block: ModelBlock,
  prefix: string,
  nodePos: number,
  nodeSize: number,
): DecorationSpec[] {
  const base = nodePos + 1;
  const out: DecorationSpec[] = [
    {
      type: "node",
      from: nodePos,
      to: nodePos + nodeSize,
      classes: [PE_BLOCK, blockClass(prefix)],
      kind: "block",
    },
  ];
  for (const p of pieces(block, prefix)) {
    const spec = specOf(p, prefix, base);
    const lang = p.kind === "run" ? block.runs[p.run]?.lang : null;
    out.push(spec.type === "inline" && lang ? { ...spec, lang } : spec);
  }
  return out;
}

function specOf(p: Piece, prefix: string, base: number): DecorationSpec {
  const one = (at: number, classes: string[], kind: CssKind, to = at + 1): DecorationSpec => ({
    type: "inline",
    from: base + at,
    to: base + to,
    classes,
    kind,
    inclusiveEnd: false,
  });
  switch (p.kind) {
    case "run":
      return {
        type: "inline",
        from: base + p.from,
        to: base + p.to,
        classes: [PE_RUN, runClass(prefix, p.run)],
        kind: "run",
        inclusiveEnd: true,
        ...(p.from === 0 ? { inclusiveStart: true } : {}),
      };
    case "gap":
      return one(p.at, [p.id], "gap");
    case "zero":
      return one(p.at, [PE_ZERO], "zero");
    case "hidden":
      return one(p.from, [PE_ZERO], "zero", p.to);
    case "margin":
      // The whole first character (a surrogate pair, a letter and its accents).
      return one(p.at, [p.id], "margin", p.to);
    case "break":
      return {
        type: "widget",
        at: base + p.at,
        side: -2,
        key: p.id,
        element: "div",
        classes: [PE_BREAK, p.id],
        kind: "break",
      };
    case "mark":
      return {
        type: "widget",
        at: base + p.at,
        side: -1,
        key: p.id,
        element: "span",
        classes: [PE_MARK, p.id],
        kind: "mark",
      };
  }
}
