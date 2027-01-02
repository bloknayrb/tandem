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

/**
 * Static classes, one rule each in the plugin's base sheet. A paired block
 * carries none (it is the block holding spacers, `PE_BREAK`), and nor does a
 * collapsed one (any other top-level block not marked flowing or free), so
 * neither costs ProseMirror a top-level node decoration (PR 4.5).
 */
/** A top-level block in browser flow that was never paired (made since the layout). */
export const PE_FREE = "pmd-pe-free";
/**
 * Added to a free block whose leaf before it is free too: its top margin is
 * then the gap less a whole pitch (\`--pmd-pe-after\`), not less a paired
 * block's half-size line box (PR 3027 review 22).
 */
export const PE_AFTER_FREE = "pmd-pe-free-after";
/** Added to a once-paired block that now flows the browser's way. */
export const PE_FLOW = "pmd-pe-flow";

export const PE_RUN = "pmd-pe-run";
export const PE_ZERO = "pmd-pe-z";
export const PE_BREAK = "pmd-pe-brk";
export const PE_MARK = "pmd-pe-mark";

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

export function runClass(prefix: string, run: number): string {
  return `${prefix}-r${run}`;
}

/**
 * The specs for one paired block whose node starts at document position
 * `nodePos` (its text at `nodePos + 1`, as `textOfNode` counts it). The
 * block itself carries no node decoration: the base sheet's `PAIRED` child
 * rule finds it by the spacer it holds (`PE_BREAK`, line 0's).
 */
export function blockSpecs(block: ModelBlock, prefix: string, nodePos: number): DecorationSpec[] {
  const base = nodePos + 1;
  const out: DecorationSpec[] = [];
  for (const p of pieces(block, prefix)) {
    const spec = specOf(p, prefix, base);
    const lang = p.kind === "run" ? block.runs[p.run]?.lang : null;
    out.push(spec.type === "inline" && lang ? { ...spec, lang } : spec);
  }
  return out;
}

/** A line's spacer widget (`<prefix>-s<line>`) at document position `at`. */
export function breakSpec(id: string, at: number): DecorationSpec {
  return {
    type: "widget",
    at,
    side: -2,
    key: id,
    element: "div",
    classes: [PE_BREAK, id],
    kind: "break",
  };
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
      return breakSpec(p.id, base + p.at);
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
