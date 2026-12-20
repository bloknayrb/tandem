/**
 * What the editor needs from a `.pmd`'s other sections to draw its body:
 * the page breaks the style asks for, the form's values and the body's
 * language. The server reads these when it reads the file (the sections never
 * enter the Y.Doc); the editor asks for them once per document and matches the
 * break rules against the blocks it draws.
 *
 * Pure, and shared, so the matching is tested where the reading is.
 */

/** One compound selector: `h1.cover`, `#why`, `.wide`, `note` (LAYOUT 3.2). */
export interface Compound {
  type?: string;
  id?: string;
  classes: string[];
}

/** A style rule that sets `break-before` or `break-after`, with its cascade place. */
export interface BreakRule {
  /** Compounds joined by the descendant combinator, outermost first. */
  chain: Compound[];
  /** Ids, classes, types: compared in that order (CSS specificity). */
  specificity: [number, number, number];
  /** Source order across the default sheet and the document's: the later wins a tie. */
  order: number;
  before?: string;
  after?: string;
}

/**
 * A style rule that sets a number mark (LAYOUT 7.3), with its cascade place.
 * `group: null` is `number-group: none`.
 */
export interface NumberRule {
  chain: Compound[];
  specificity: [number, number, number];
  order: number;
  decimal?: string;
  group?: string | null;
  minus?: string;
  /** The marks this rule sets `!important`: they win over any plain one. */
  important?: NumberProp[];
}

/** How a number cell is shown (LAYOUT 7.3); `group: null` means no groups. */
export interface NumberFormat {
  decimal: string;
  group: string | null;
  minus: string;
}

/**
 * The number marks Tandem draws (LAYOUT 7.3): one character each, from a short
 * list per mark, so no style can make a drawn amount read differently from its
 * source (a blank or `+`-like minus, a digit-like mark, a minus the same as the
 * decimal point). The minus list shares no character with the other two; the
 * decimal and group lists overlap (`.`, `,`), so `resolveNumberFormat` drops a
 * group mark that is the decimal mark, which keeps the point readable. A mark off its list is skipped,
 * by the reader and by the editor's fetch; the number then uses the default.
 */
const MARKS: Record<NumberProp, ReadonlySet<string>> = {
  // Full stop, comma, middle dot, Arabic decimal separator.
  decimal: new Set([".", ",", "\u00B7", "\u066B"]),
  // Full stop, comma, apostrophe, right single quote, space, no-break space,
  // narrow no-break space, thin space, Arabic thousands separator.
  group: new Set([".", ",", "'", "\u2019", " ", "\u00A0", "\u202F", "\u2009", "\u066C"]),
  // Hyphen-minus, minus sign, figure dash, en dash.
  minus: new Set(["-", "\u2212", "\u2012", "\u2013"]),
};

export type NumberProp = "decimal" | "group" | "minus";

export function isNumberMark(mark: unknown, prop: NumberProp): mark is string {
  return typeof mark === "string" && MARKS[prop].has(mark);
}

/** A number rule as the editor's fetch accepts it; anything else is dropped. */
export function isNumberRule(x: unknown): x is NumberRule {
  const r = x as Partial<NumberRule> | null;
  if (typeof r !== "object" || r === null) return false;
  if (!Array.isArray(r.chain) || !r.chain.every(isCompound)) return false;
  return isRanked(r) && marksOk(r);
}

function isRanked(r: Partial<NumberRule>): boolean {
  const sp = r.specificity;
  return (
    Array.isArray(sp) &&
    sp.length === 3 &&
    sp.every((n) => typeof n === "number") &&
    typeof r.order === "number"
  );
}

function marksOk(r: Partial<NumberRule>): boolean {
  const imp = r.important;
  if (imp !== undefined && !(Array.isArray(imp) && imp.every(isNumberProp))) return false;
  if (r.decimal !== undefined && !isNumberMark(r.decimal, "decimal")) return false;
  if (r.minus !== undefined && !isNumberMark(r.minus, "minus")) return false;
  return r.group === undefined || r.group === null || isNumberMark(r.group, "group");
}

function isNumberProp(p: unknown): p is NumberProp {
  return typeof p === "string" && Object.hasOwn(MARKS, p);
}

function isCompound(x: unknown): x is Compound {
  const c = x as Partial<Compound> | null;
  return (
    typeof c === "object" &&
    c !== null &&
    (c.type === undefined || typeof c.type === "string") &&
    (c.id === undefined || typeof c.id === "string") &&
    Array.isArray(c.classes) &&
    c.classes.every((k) => typeof k === "string")
  );
}

export const DEFAULT_NUMBER_FORMAT: NumberFormat = { decimal: ".", group: null, minus: "-" };

export interface PmdViewData {
  breaks: BreakRule[];
  /** Rules that set number marks; drawn tables read them. Absent: none. */
  numbers?: NumberRule[];
  /** `name: value` entries of the form section (SPEC 2.3). */
  form: Record<string, string>;
  /** The meta section's `lang`, when it has the shape of a language tag. */
  lang?: string;
  /** The file's image assets that passed the server's checks (`GET /api/pmd/asset`). */
  assets?: PmdAsset[];
}

/** SPEC 2.2's asset id, capped at 128 characters (Tandem's cap). The one copy: reader, route, view. */
export const PMD_ASSET_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** The image types the editor draws. Never SVG: an SVG is a document that can run script. */
export const PMD_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type PmdImageType = (typeof PMD_IMAGE_TYPES)[number];

/** One image asset (SPEC 2.2) the editor may draw, with its size from the file's own header. */
export interface PmdAsset {
  id: string;
  type: PmdImageType;
  /** Pixel width and height, read from the image header (no decode). */
  w: number;
  h: number;
  /** A short hash of the bytes: the asset's version, part of its URL. */
  v: string;
}

/** An element as the style sees it (LAYOUT 3.1). */
export interface StyleElement {
  type: string;
  id?: string;
  classes?: readonly string[];
}

/** Rules can be many; a cap keeps a hostile file from making every draw slow. */
export const MAX_BREAK_RULES = 1000;
export const MAX_NUMBER_RULES = 1000;
export const MAX_FORM_ENTRIES = 2000;
export const MAX_FORM_VALUE = 2000;

function matchesCompound(c: Compound, el: StyleElement): boolean {
  if (c.type !== undefined && c.type !== el.type) return false;
  if (c.id !== undefined && c.id !== el.id) return false;
  return c.classes.every((k) => el.classes?.includes(k) ?? false);
}

/** Whether `chain` selects `el`, whose ancestors are given outermost first. */
export function matchesChain(
  chain: readonly Compound[],
  el: StyleElement,
  ancestors: readonly StyleElement[],
): boolean {
  if (chain.length === 0 || !matchesCompound(chain[chain.length - 1], el)) return false;
  // Descendant combinator: each earlier compound matches some ancestor, in order.
  let a = ancestors.length - 1;
  for (let i = chain.length - 2; i >= 0; i--) {
    while (a >= 0 && !matchesCompound(chain[i], ancestors[a])) a--;
    if (a < 0) return false;
    a--;
  }
  return true;
}

interface Ranked {
  specificity: [number, number, number];
  order: number;
}

function beats(r: Ranked, than: Ranked): boolean {
  for (let i = 0; i < 3; i++) {
    if (r.specificity[i] !== than.specificity[i]) return r.specificity[i] > than.specificity[i];
  }
  return r.order > than.order;
}

/** Whether the cascade puts a page break before and after `el`. */
export function resolveBreaks(
  rules: readonly BreakRule[],
  el: StyleElement,
  ancestors: readonly StyleElement[],
): { before: boolean; after: boolean } {
  let before: BreakRule | undefined;
  let after: BreakRule | undefined;
  for (const r of rules) {
    if (r.before === undefined && r.after === undefined) continue;
    if (!matchesChain(r.chain, el, ancestors)) continue;
    if (r.before !== undefined && (!before || beats(r, before))) before = r;
    if (r.after !== undefined && (!after || beats(r, after))) after = r;
  }
  return { before: before?.before === "page", after: after?.after === "page" };
}

/** The rule that sets `prop` on `el` itself, if any. */
function winnerFor(
  rules: readonly NumberRule[],
  prop: NumberProp,
  el: StyleElement,
  ancestors: readonly StyleElement[],
): NumberRule | undefined {
  let best: NumberRule | undefined;
  let bestImp = false;
  for (const r of rules) {
    if (r[prop] === undefined || !matchesChain(r.chain, el, ancestors)) continue;
    const imp = r.important?.includes(prop) ?? false;
    // An `!important` mark beats a plain one whatever their specificity (CSS Cascade 6.4).
    if (!best || (imp && !bestImp) || (imp === bestImp && beats(r, best))) {
      best = r;
      bestImp = imp;
    }
  }
  return best;
}

/**
 * The number marks `el` (a `td`) is shown with. The properties are inherited
 * (LAYOUT 3.3, 7.3): one no rule sets on the cell comes from its row, then
 * its table, and so on out.
 */
export function resolveNumberFormat(
  rules: readonly NumberRule[],
  el: StyleElement,
  ancestors: readonly StyleElement[],
): NumberFormat {
  const out: NumberFormat = { ...DEFAULT_NUMBER_FORMAT };
  if (rules.length === 0) return out;
  const path = [...ancestors, el];
  for (const prop of ["decimal", "group", "minus"] as const) {
    for (let k = path.length - 1; k >= 0; k--) {
      const r = winnerFor(rules, prop, path[k], path.slice(0, k));
      if (!r) continue;
      if (prop === "group") out.group = r.group ?? null;
      else out[prop] = r[prop] as string;
      break;
    }
  }
  // A group mark the same as the decimal mark leaves no readable decimal point.
  if (out.group === out.decimal) out.group = null;
  return out;
}

const NUMBER = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

/**
 * A number cell's text as shown (LAYOUT 7.3), or null when the cell does not
 * hold a number written in SPEC 3.5's one way for `decimals` (then it is shown
 * as written). No digit is added, dropped or changed.
 */
export function formatNumber(raw: string, decimals: number, f: NumberFormat): string | null {
  const m = NUMBER.exec(raw);
  if (!m) return null;
  const [, sign, int, frac = ""] = m;
  if (frac.length !== decimals || (decimals === 0 && raw.includes("."))) return null;
  if (int.length + frac.length > 18) return null;
  if (sign && /^0*$/.test(int + frac)) return null;
  let grouped = int;
  if (f.group !== null && int.length > 3) {
    const parts: string[] = [];
    for (let end = int.length; end > 0; end -= 3)
      parts.unshift(int.slice(Math.max(0, end - 3), end));
    grouped = parts.join(f.group);
  }
  return `${sign ? f.minus : ""}${grouped}${frac ? f.decimal + frac : ""}`;
}

/** The page break the default stylesheet gives (LAYOUT 9). */
export const DEFAULT_BREAK_RULES: readonly BreakRule[] = [
  {
    chain: [{ type: "page-break", classes: [] }],
    specificity: [0, 0, 1],
    order: 0,
    before: "page",
  },
];
