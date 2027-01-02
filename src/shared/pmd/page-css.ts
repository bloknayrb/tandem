/**
 * The CSS an editable page's decorations may carry (ADR-063 rule 9: no
 * decoration may move a line except through the lengths the record gives).
 *
 * Every declaration the page-editing plugin writes, inline or in its
 * per-page stylesheet, is built here, so the allowlist below is the whole
 * of it; `tests/shared/pmd-page-css.test.ts` builds every kind and checks
 * each property against its kind's list, and that `position`, `transform`
 * and `content` appear nowhere. Lengths are CSS px, written to 1/64 px or
 * finer so the read-back's snapped values survive serialisation.
 */
import { CONTAINER_ELEMENTS } from "./containers.js";
import { PMD_FACE_FAMILY } from "./edit-on-pages.js";
import type { ModelRun } from "./page-model.js";

/** What a decoration is, for its allowlist. */
export type CssKind =
  /**
   * A run's style over its words: face, size, colour, features. A run's
   * language is not CSS: it goes on the decoration as a `lang` attribute.
   */
  | "run"
  /** A gap's first character: its letter-spacing carries the gap. */
  | "gap"
  /** A gap character drawn with no width. */
  | "zero"
  /** A word's first character carrying a line's x or a split word's gap. */
  | "margin"
  /** The paired block itself (a node decoration). */
  | "block"
  /** A block spacer widget before a line. */
  | "break"
  /** The zero-size baseline mark widget at a line's start. */
  | "mark"
  /** A block the applied layout could not place: its text collapsed, the drawing shows it. */
  | "collapsed"
  /** The editor's own box in the mode: the pages' width and their total height. */
  | "frame"
  /**
   * A once-paired block in browser flow (`-f`), or a new block after it
   * (`-c`, column only): its column, first-line indent and line pitch as it
   * was last laid out, so typed text stays inside the page until the next
   * layout. `margin-top` lifts the block by what its taller line box adds
   * above the first baseline.
   */
  | "flow";

/**
 * A flowing or free block's column left: the mode's CSS forces `margin-left`
 * to it with `!important` (0 when unset), so no editor rule on the block (a
 * page break's negative margin) moves it off the page.
 */
export const PE_LEFT_VAR = "--pmd-pe-left";
/**
 * A flowing block's first-line lift, forced the same way (0 with no rule), so
 * an editor rule on the block (a heading's top margin) never moves its typed
 * lines off their place. Its line pitch is forced in its own rule instead
 * (`flowCss`): with no rule the editor's own pitch must stand, which no
 * fallback of a variable can say.
 */
export const PE_TOP_VAR = "--pmd-pe-top";

/**
 * A typed block's top margin (\`-t\`) when it follows another free block, whose
 * line boxes are a whole pitch high rather than a paired block's half size:
 * the same gap, less that pitch (PR 3027 review 22), less the \`drop\` that
 * block already has below it (a margin it adds to, or collapses with).
 */
export const PE_AFTER_VAR = "--pmd-pe-after";

export const CSS_ALLOWED: Readonly<Record<CssKind, readonly string[]>> = {
  run: [
    "font-family",
    "font-size",
    "color",
    "font-feature-settings",
    "font-kerning",
    "font-variant-ligatures",
    "font-weight",
    "font-style",
    "font-synthesis",
  ],
  gap: ["letter-spacing"],
  zero: ["display", "width", "overflow", "white-space"],
  margin: ["margin-inline-start"],
  block: ["white-space", "line-height"],
  break: ["display", "height"],
  mark: ["display", "width", "height"],
  collapsed: ["height", "overflow", "contain"],
  frame: ["width", "min-height"],
  flow: [PE_LEFT_VAR, PE_TOP_VAR, PE_AFTER_VAR, "width", "text-indent", "line-height"],
};

/** Never allowed on any kind: each moves a box without moving its line. */
export const CSS_FORBIDDEN = ["position", "transform", "content", "float", "translate"] as const;

export type Declarations = [property: string, value: string][];

/** A length in px, enough digits for a 1/64 px grid at any zoom. */
function px(v: number): string {
  if (!Number.isFinite(v)) throw new RangeError(`not a length: ${v}`);
  return `${Number(v.toFixed(6))}px`;
}

/** A run's colour, as `readRuns` admits it: RGB or RGBA hex. */
const COLOUR = /^[0-9a-f]{6}(?:[0-9a-f]{2})?$/;
/** An OpenType feature tag. */
const TAG = /^[a-z0-9]{4}$/;

/**
 * A run's face without its weight and style: the family, size and features.
 * For a block typed after a drawn one (`-t`), whose own bold or italic marks
 * must still show: there the browser may synthesize them, as in the editor.
 */
export function faceCss(run: ModelRun, family: string): Declarations {
  // The face's generated family, checked again here so no other text reaches CSS.
  if (!PMD_FACE_FAMILY.test(family)) throw new RangeError("bad family");
  if (!COLOUR.test(run.colour)) throw new RangeError("bad colour");
  const features = run.features.map(([tag, value]) => {
    if (!TAG.test(tag) || !Number.isInteger(value) || value < 0 || value > 65_535)
      throw new RangeError("bad feature");
    return `"${tag}" ${value}`;
  });
  return [
    ["font-family", `"${family}"`],
    ["font-size", px((run.size * 96) / 72)],
    ["font-feature-settings", features.length ? features.join(", ") : "normal"],
    // The engine kerns and ligates as the file says; the editor's own
    // `font-variant-ligatures: none` (tiptap-base.css) must not win here.
    ["font-kerning", "normal"],
    ["font-variant-ligatures", "normal"],
  ];
}

export function runCss(run: ModelRun, family: string): Declarations {
  return [
    ...faceCss(run, family),
    // Each face is loaded at weight 400 and normal style, and its own glyphs
    // are already bold or italic where the file says so. A heading or a
    // bold or italic mark around the run must not make the browser fake it
    // again (thicker glyphs, and wider advances in WebKit).
    ["font-weight", "400"],
    ["font-style", "normal"],
    ["font-synthesis", "none"],
  ];
}

/**
 * A run's colour alone, in its own sheet (it changes with the page drawings,
 * the lengths do not). `drawn` false writes black with the run's own alpha:
 * the page under it is plain white until its drawing shows (rule 4), and the
 * theme's ink can be near-white. Never the theme's colour.
 */
export function runColourCss(run: ModelRun, drawn: boolean): Declarations {
  if (!COLOUR.test(run.colour)) throw new RangeError("bad colour");
  return [["color", drawn ? `#${run.colour}` : `#000000${run.colour.slice(6)}`]];
}

export function gapCss(letterSpacing: number): Declarations {
  return [["letter-spacing", px(letterSpacing)]];
}

export function zeroCss(): Declarations {
  return [
    ["display", "inline-block"],
    ["width", "0"],
    ["overflow", "clip"],
    ["white-space", "pre"],
  ];
}

export function marginCss(start: number): Declarations {
  return [["margin-inline-start", px(start)]];
}

/**
 * The paired block: line-height below every face's own, so spacers alone set
 * the lines' tops (the first line's too; the mode's CSS holds the block's own
 * margin-top at 0).
 */
export function blockCss(): Declarations {
  return [
    ["white-space", "pre"],
    ["line-height", "0.5"],
  ];
}

export function breakCss(height: number): Declarations {
  if (height < 0) throw new RangeError("a spacer cannot be negative");
  return [
    ["display", "block"],
    ["height", px(height)],
  ];
}

export function markCss(): Declarations {
  return [
    ["display", "inline-block"],
    ["width", "0"],
    ["height", "0"],
  ];
}

/** An unsupported block's text, kept in the accessibility tree but drawn nowhere. */
export function collapsedCss(): Declarations {
  return [
    ["height", "0"],
    ["overflow", "clip"],
    ["contain", "strict"],
  ];
}

/** A flowing block's place in its column (`flow-lengths.ts` works the values out). */
export interface FlowBox {
  /** The column's left, CSS px from the page's left. */
  left: number;
  width: number;
  /** Line 0's start less the column's left; 0 for a centred block. */
  indent: number;
  lineHeight: number;
  /** How far the taller line box pushes line 0's baseline down: the block is lifted by it. */
  lift: number;
  /**
   * How far below this block, while it is paired, a block typed after it
   * (`-t`) starts, so its first line sits where the layout would put the next
   * line (the Windows hand test of PR 3027: a new list item drew 10 px high,
   * over the item above, until the next layout).
   */
  drop: number;
}

/** The column alone, for a block made after a flowing or paired one. */
export function columnCss(f: Pick<FlowBox, "left" | "width">): Declarations {
  if (!(f.width > 0)) throw new RangeError("bad column");
  return [
    [PE_LEFT_VAR, px(f.left)],
    ["width", px(f.width)],
  ];
}

/** The line pitch alone, for a typed block after a flowing or paired one (`-t`). */
export function textPitchCss(f: Pick<FlowBox, "lineHeight" | "drop" | "lift">): Declarations {
  if (!(f.lineHeight > 0) || !(f.drop >= 0) || !(f.lift >= 0)) throw new RangeError("bad pitch");
  // Important, as in flowCss: a box fence's `line-height: 1` outranks this rule.
  return [
    ["line-height", `${px(f.lineHeight)} !important`],
    [PE_TOP_VAR, px(f.drop)],
    // \`drop\` is the gap less \`lift\` and half the size, and the pitch is
    // twice \`lift\` plus half the size, so the gap less the pitch is
    // \`drop - lift\`; the block before has \`drop\` below it already.
    [PE_AFTER_VAR, px(Math.max(0, f.drop - f.lift) - f.drop)],
  ];
}

export function flowCss(f: FlowBox): Declarations {
  if (!(f.lineHeight > 0) || f.lift < 0) throw new RangeError("bad flow");
  return [
    ...columnCss(f),
    ["text-indent", px(f.indent)],
    // Important: a box fence's `line-height: 1` (0,3,0) outranks this rule.
    ["line-height", `${px(f.lineHeight)} !important`],
    [PE_TOP_VAR, px(-f.lift)],
  ];
}

export function frameCss(width: number, height: number): Declarations {
  if (!(width > 0) || !(height >= 0)) throw new RangeError("bad frame");
  return [
    ["width", px(width)],
    ["min-height", px(height)],
  ];
}

const CLASS = /^[a-z][a-z0-9-]*$/;

/**
 * `decls` when each is allowed for `kind` and its value holds nothing that
 * could end a declaration; throws otherwise. Both a rule and an inline style
 * (a spacer's height, set on its own element) are built only from these.
 */
export function checkedDeclarations(kind: CssKind, decls: Declarations): Declarations {
  for (const [p, v] of decls) {
    if (!CSS_ALLOWED[kind].includes(p)) throw new RangeError(`${p} is not allowed on ${kind}`);
    if (/[;{}\\]/.test(v)) throw new RangeError(`bad value for ${p}`);
  }
  return decls;
}

/**
 * One stylesheet rule for a class, from declarations each allowed for `kind`.
 * `scope`, a class on an ancestor (the editor's root in the mode), lifts the
 * rule above the editor's own element rules, such as a paragraph's margin.
 */
export function cssRule(
  kind: CssKind,
  className: string,
  decls: Declarations,
  scope?: string,
): string {
  if (!CLASS.test(className) || (scope !== undefined && !CLASS.test(scope)))
    throw new RangeError("bad class");
  checkedDeclarations(kind, decls);
  const sel = scope === undefined ? `.${className}` : `.${scope} .${className}`;
  return `${sel}{${decls.map(([p, v]) => `${p}:${v}`).join(";")}}`;
}

const ANY_CLASS = /^[A-Za-z][A-Za-z0-9-]*$/;

/** Blocks with any of these classes, or holding an element with any of `has`. */
export interface ChildSelector {
  classes: readonly string[];
  has: readonly string[];
}

function selectorList(sel: ChildSelector): string {
  const all = [...sel.classes, ...sel.has];
  if (all.length === 0 || !all.every((c) => ANY_CLASS.test(c))) throw new RangeError("bad class");
  return [...sel.classes.map((c) => `.${c}`), ...sel.has.map((c) => `:has(.${c})`)].join(",");
}

/**
 * The containers the mode walks into (lists, items, quotes), as the editor
 * draws them: their children are leaves as the root's are (lists-and-quotes
 * plan L2b). Not inside a table cell, whose contents the page draws.
 */
export const CONTAINER_TAGS = Object.values(CONTAINER_ELEMENTS)
  .map((t) => t.toLowerCase())
  .join(",");

/**
 * The elements whose children are leaves: the mode's root, and every
 * container in it but one in a table cell. `:where` weighs nothing, so a rule
 * on a leaf weighs what it did when only the root's children were leaves.
 */
export function leafParents(scope: string): string {
  if (!CLASS.test(scope)) throw new RangeError("bad class");
  return `:is(.${scope},.${scope} :where(${CONTAINER_TAGS}):not(:where(td,th) *))`;
}

/**
 * The part of `childSelector` after the `>`: a leaf that is `is` (any of it)
 * and not `not` (none of it), and never a container, which `:has()` would
 * otherwise match by the leaf inside it (plan Rev 2 C1). Weighs no more for it.
 */
export function leafPart(sel: { is?: ChildSelector; not?: ChildSelector }): string {
  if (!sel.is && !sel.not) throw new RangeError("a child selector names something");
  const is = sel.is ? `:is(${selectorList(sel.is)})` : "";
  const not = sel.not ? `:not(${selectorList(sel.not)})` : "";
  return `${is}${not}:not(:where(${CONTAINER_TAGS}))`;
}

/**
 * The selector for the leaves of `scope` (the mode's root; see `leafParents`)
 * that are `is` and not `not`. A paired or collapsed block carries no class of
 * its own (PR 4.5), so its rules name it by what it holds and what it is not.
 * Every class is checked.
 */
export function childSelector(
  scope: string,
  sel: { is?: ChildSelector; not?: ChildSelector },
): string {
  return `${leafParents(scope)}>${leafPart(sel)}`;
}

/** One rule for `childSelector`'s blocks, from declarations each allowed for `kind`. */
export function childRule(
  kind: CssKind,
  scope: string,
  sel: { is?: ChildSelector; not?: ChildSelector },
  decls: Declarations,
): string {
  checkedDeclarations(kind, decls);
  return `${childSelector(scope, sel)}{${decls.map(([p, v]) => `${p}:${v}`).join(";")}}`;
}
