/**
 * Read what the editor draws from a `.pmd`'s non-body sections
 * (`src/shared/pmd/view-data.ts`): the style's page breaks, the form's values
 * and the meta's `lang`. Runs in the load worker beside the body's reader.
 *
 * The style is scanned, not validated: LAYOUT 3 makes anything outside its
 * subset an error, but an invalid style must not stop the body from being
 * drawn, so a rule this scanner can't read is skipped and the rest are kept.
 * Linear in the section: one forward scan, no regular expression over it.
 */
import {
  type BreakRule,
  type Compound,
  DEFAULT_BREAK_RULES,
  isNumberMark,
  MAX_BREAK_RULES,
  MAX_FORM_ENTRIES,
  MAX_FORM_VALUE,
  MAX_NUMBER_RULES,
  type NumberProp,
  type NumberRule,
  type PmdViewData,
} from "../../../shared/pmd/view-data.js";
import { getSection, type PmdContainer } from "./container.js";

const COMPOUND = /^([a-z][a-z0-9-]*)?((?:[.#][A-Za-z0-9_-]+)*)$/;
const LANG_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/;
const ENTRY_NAME = /^[a-z][a-z0-9-]*$/;

/*
 * The parsing below uses string methods, never a regex that backtracks over a
 * line: a file's form, meta and style lines are any length, and the parse
 * runs on the worker every other request waits behind.
 */

/** `s` with spaces and tabs (only) taken off both ends. */
function trimSpaceTab(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && (s[a] === " " || s[a] === "\t")) a++;
  while (b > a && (s[b - 1] === " " || s[b - 1] === "\t")) b--;
  return s.slice(a, b);
}

/** One `name: value` line, or null for a line that is not one. */
export function readEntry(line: string): [string, string] | null {
  const colon = line.indexOf(":");
  if (colon < 1) return null;
  const name = line.slice(0, colon);
  if (!ENTRY_NAME.test(name)) return null;
  return [name, trimSpaceTab(line.slice(colon + 1))];
}

/** A declaration's value with a trailing `!important` dropped. */
function withoutImportant(value: string): string {
  if (!value.toLowerCase().endsWith("important")) return value;
  const rest = value.slice(0, -"important".length).trimEnd();
  return rest.endsWith("!") ? rest.slice(0, -1).trimEnd() : value;
}

/** One compound, or null for a form outside LAYOUT 3.2's subset. */
export function parseCompound(src: string): Compound | null {
  const m = COMPOUND.exec(src);
  if (!m || src === "") return null;
  const out: Compound = { classes: [] };
  if (m[1]) out.type = m[1];
  for (const part of m[2].match(/[.#][A-Za-z0-9_-]+/g) ?? []) {
    if (part[0] === "#") {
      if (out.id !== undefined) return null;
      out.id = part.slice(1);
    } else {
      out.classes.push(part.slice(1));
    }
  }
  return out;
}

/** A selector list's chains; a selector the subset lacks drops only itself. */
function parseSelectors(prelude: string): Compound[][] {
  const chains: Compound[][] = [];
  for (const sel of prelude.split(",")) {
    const parts = sel
      .trim()
      .split(/[ \t\n]+/)
      .filter(Boolean);
    if (parts.length === 0) continue;
    const chain = parts.map(parseCompound);
    if (chain.every((c): c is Compound => c !== null)) chains.push(chain);
  }
  return chains;
}

function specificity(chain: Compound[]): [number, number, number] {
  let ids = 0;
  let classes = 0;
  let types = 0;
  for (const c of chain) {
    if (c.id !== undefined) ids++;
    classes += c.classes.length;
    if (c.type !== undefined) types++;
  }
  return [ids, classes, types];
}

/** The style's text with comments blanked, so offsets don't matter and strings survive. */
function stripComments(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const c = css[i];
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 2;
      out += " ";
    } else if (c === '"' || c === "'") {
      const start = i;
      i++;
      while (i < css.length && css[i] !== c && css[i] !== "\n") i += css[i] === "\\" ? 2 : 1;
      i++;
      out += css.slice(start, i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Index just past the `}` that closes the block opened at `open`, honouring strings. */
function blockEnd(css: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < css.length) {
    const c = css[i];
    if (c === '"' || c === "'") {
      i++;
      while (i < css.length && css[i] !== c && css[i] !== "\n") i += css[i] === "\\" ? 2 : 1;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return css.length;
}

/** `url(` with an unquoted address, in any case; CSS ends it at `)`. */
const UNQUOTED_URL = /^url\(\s*(?![\s"'])/i;

/**
 * One rule's block split at each `;` outside a string or an unquoted `url(...)`
 * (a `;` in either ends nothing, and a quote inside such a url starts no string).
 */
function splitDecls(block: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < block.length; i = skipped(block, i) + 1) {
    if (block[i] === ";") {
      out.push(block.slice(start, i));
      start = i + 1;
    }
  }
  out.push(block.slice(start));
  return out;
}

/** Where a string or an unquoted url starting at `i` ends (its last character), else `i`. */
function skipped(block: string, i: number): number {
  const c = block[i];
  if (c === '"' || c === "'") {
    let j = i + 1;
    while (j < block.length && block[j] !== c && block[j] !== "\n") j += block[j] === "\\" ? 2 : 1;
    return j;
  }
  if ((c === "u" || c === "U") && !/[\w-]/.test(block[i - 1] ?? "")) {
    if (UNQUOTED_URL.test(block.slice(i, i + 64))) {
      const close = block.indexOf(")", i);
      return close === -1 ? block.length : close;
    }
  }
  return i;
}

/** The value of each break declaration in one rule's block. */
function breakDecls(block: string): { before?: string; after?: string } {
  const out: { before?: string; after?: string } = {};
  for (const decl of splitDecls(block)) {
    const colon = decl.indexOf(":");
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const value = decl
      .slice(colon + 1)
      .trim()
      .toLowerCase();
    // `page !important` still means page; importance itself is not weighed.
    const plain = withoutImportant(value);
    if (prop === "break-before") out.before = plain;
    else if (prop === "break-after") out.after = plain;
  }
  return out;
}

/**
 * Each element rule of a style section, in order: its selector text and the
 * text of its block. `visit` returns false to stop.
 */
function eachRule(css: string, visit: (head: string, block: string) => boolean): void {
  const src = stripComments(css);
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("{", i);
    if (open === -1) break;
    const prelude = src.slice(i, open);
    // A statement with no block (`@import x;`) ends at its semicolon.
    const semi = prelude.lastIndexOf(";");
    const head = (semi === -1 ? prelude : prelude.slice(semi + 1)).trim();
    const end = blockEnd(src, open);
    i = end;
    // At-rules (`@page`, `@font-face`) hold no element rules.
    if (head.startsWith("@") || head === "") continue;
    // An unclosed last block runs to the end of the section, and keeps its last character.
    const close = src[end - 1] === "}" ? end - 1 : end;
    if (!visit(head, src.slice(open + 1, close))) return;
  }
}

/** The rules of a style section that set a break, after the default sheet's. */
export function readBreakRules(css: string): BreakRule[] {
  const rules: BreakRule[] = [...DEFAULT_BREAK_RULES];
  let order = rules.length;
  eachRule(css, (head, block) => {
    const { before, after } = breakDecls(block);
    if (before === undefined && after === undefined) return true;
    for (const chain of parseSelectors(head)) {
      rules.push({ chain, specificity: specificity(chain), order: order++, before, after });
      if (rules.length >= MAX_BREAK_RULES) return false;
    }
    return true;
  });
  return rules;
}

/** A mark (LAYOUT 7.3) as a CSS string in either quote, escapes decoded, if `isNumberMark` allows it. */
function readMark(value: string, prop: NumberProp): string | undefined {
  const q = value[0];
  if (value.length < 3 || (q !== '"' && q !== "'") || value[value.length - 1] !== q)
    return undefined;
  const mark = cssUnescape(value.slice(1, -1));
  return mark !== null && isNumberMark(mark, prop) ? mark : undefined;
}

/**
 * A CSS string's escapes decoded (CSS Syntax 4.3.7): `\` and 1 to 6 hex digits,
 * one whitespace after them dropped, or `\` and any other character for itself.
 * Null for an escape that names no character a mark could be (0, a surrogate,
 * past U+10FFFF) or a trailing `\`.
 */
function cssUnescape(s: string): string | null {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "\\") {
      out += s[i];
      continue;
    }
    const hex = /^[0-9a-fA-F]{1,6}/.exec(s.slice(i + 1, i + 7));
    if (hex) {
      const cp = Number.parseInt(hex[0], 16);
      if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i += hex[0].length;
      if (/^[ \t\n]$/.test(s[i + 1] ?? "")) i++;
    } else if (i + 1 < s.length) {
      out += s[++i];
    } else return null;
  }
  return out;
}

type NumberDecls = Omit<NumberRule, "chain" | "specificity" | "order">;

// A Map, so a property named after an Object member (`constructor`) finds nothing.
const NUMBER_PROPS = new Map<string, NumberProp>([
  ["number-decimal", "decimal"],
  ["number-group", "group"],
  ["number-minus", "minus"],
]);

/**
 * The number marks one rule's block sets; a value it can't read is skipped.
 * A trailing `!important` is read past and not weighed: LAYOUT 3.2 has none,
 * so a later declaration in the block wins, as for the breaks.
 */
function numberDecls(block: string): NumberDecls {
  const out: NumberDecls = {};
  for (const decl of splitDecls(block)) {
    const colon = decl.indexOf(":");
    if (colon === -1) continue;
    const prop = NUMBER_PROPS.get(decl.slice(0, colon).trim().toLowerCase());
    if (!prop) continue;
    // The mark keeps its case; only `!important` and `none` are matched without it.
    const value = withoutImportant(decl.slice(colon + 1).trim());
    const mark = prop === "group" && value.toLowerCase() === "none" ? null : readMark(value, prop);
    if (mark === undefined) continue;
    if (prop === "group") out.group = mark;
    else if (mark !== null) out[prop] = mark;
  }
  return out;
}

/** The rules of a style section that set a number mark. */
export function readNumberRules(css: string): NumberRule[] {
  const rules: NumberRule[] = [];
  eachRule(css, (head, block) => {
    const d = numberDecls(block);
    if (d.decimal === undefined && d.group === undefined && d.minus === undefined) return true;
    for (const chain of parseSelectors(head)) {
      rules.push({ chain, specificity: specificity(chain), order: rules.length, ...d });
      if (rules.length >= MAX_NUMBER_RULES) return false;
    }
    return true;
  });
  return rules;
}

const EDGE =
  /^border(?:-(top|right|bottom|left|(?:inline|block)(?:-start|-end)?))?(?:-(style|width))?$/;
const EDGE_STYLE = /(?:^|\s)(?:solid|dashed|dotted|double|groove|ridge|inset|outset)(?=\s|$)/;
const NO_WIDTH = /(?:^|\s)(?:0[a-z]*|transparent)(?=\s|$)/;
const FILL = /^background(?:-color|-image)?$/;

/** Takes one declaration into the sides and the fill that are `drawn`, as the cascade would. */
function readDrawn(decl: string, drawn: Set<string>): void {
  const colon = decl.indexOf(":");
  const prop = decl.slice(0, colon).trim().toLowerCase();
  const text = withoutImportant(decl.slice(colon + 1).trim()).toLowerCase();
  const value = text.replace(/\([^)]*\)/g, "()");
  const edge = EDGE.exec(prop);
  if (FILL.test(prop)) {
    if (/^(?:none|transparent)$/.test(value)) drawn.delete("fill");
    else drawn.add("fill");
  } else if (edge) {
    const side = edge[1] ? `edge-${edge[1]}` : "edge";
    const wide = !NO_WIDTH.test(value);
    // A width alone neither draws an edge nor says that there is none.
    if (edge[2] === "width" && wide) return;
    if (wide && EDGE_STYLE.test(value)) drawn.add(side);
    else for (const d of [...drawn]) if (d === side || d.startsWith(`${side}-`)) drawn.delete(d);
  }
}

/** Whether the rules for `note` itself leave it a border or a background. */
export function drawsNote(css: string): boolean {
  const drawn = new Set<string>();
  eachRule(css, (head, block) => {
    if (parseSelectors(head).some((chain) => chain.length === 1 && isNote(chain[0]))) {
      for (const decl of splitDecls(block)) readDrawn(decl, drawn);
    }
    return true;
  });
  return drawn.size > 0;
}

const isNote = (c: Compound) => c.type === "note" && c.id === undefined && c.classes.length === 0;

/** `key: value` lines (SPEC 2.1, 2.3), first entry of a name kept, even an empty one. */
function entries(lines: readonly string[], max: number): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of lines) {
    if (out.size >= max) break;
    const m = readEntry(line);
    if (!m || out.has(m[0])) continue;
    out.set(m[0], m[1].slice(0, MAX_FORM_VALUE));
  }
  return out;
}

export function pmdViewData(c: PmdContainer): PmdViewData {
  const style = getSection(c, "style")?.lines.join("\n") ?? "";
  const form = entries(getSection(c, "form")?.lines ?? [], MAX_FORM_ENTRIES);
  const lang = entries(getSection(c, "meta")?.lines ?? [], 1000).get("lang");
  return {
    breaks: readBreakRules(style),
    numbers: readNumberRules(style),
    form: Object.fromEntries(form),
    ...(drawsNote(style) ? {} : { plainNote: true }),
    ...(lang !== undefined && LANG_TAG.test(lang) ? { lang } : {}),
  };
}
