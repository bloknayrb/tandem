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

export interface PmdViewData {
  breaks: BreakRule[];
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

function beats(r: BreakRule, than: BreakRule): boolean {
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

/** The page break the default stylesheet gives (LAYOUT 9). */
export const DEFAULT_BREAK_RULES: readonly BreakRule[] = [
  {
    chain: [{ type: "page-break", classes: [] }],
    specificity: [0, 0, 1],
    order: 0,
    before: "page",
  },
];
