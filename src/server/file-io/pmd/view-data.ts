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
  MAX_BREAK_RULES,
  MAX_FORM_ENTRIES,
  MAX_FORM_VALUE,
  MAX_NUMBER_RULES,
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
function readEntry(line: string): [string, string] | null {
  const colon = line.indexOf(":");
  if (colon < 1) return null;
  const name = line.slice(0, colon);
  if (!ENTRY_NAME.test(name)) return null;
  return [name, trimSpaceTab(line.slice(colon + 1))];
}

/** A declaration's value with a trailing `!important` dropped. */
function withoutImportant(value: string): string {
  if (!value.endsWith("important")) return value;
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

/** The value of each break declaration in one rule's block. */
function breakDecls(block: string): { before?: string; after?: string } {
  const out: { before?: string; after?: string } = {};
  for (const decl of block.split(";")) {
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

/**
 * A mark (LAYOUT 7.3): one or more characters between double quotes, none a
 * digit or a control character (a quote or a backslash can't be written).
 * Capped short, because a drawn table repeats it in every number.
 */
function readMark(value: string): string | undefined {
  if (value.length < 3 || value[0] !== '"' || value[value.length - 1] !== '"') return undefined;
  const mark = value.slice(1, -1);
  if (mark.length > MAX_MARK || /[0-9"\\\u0000-\u001f\u007f-\u009f]/.test(mark)) return undefined;
  return mark;
}

const MAX_MARK = 4;

/** The number marks one rule's block sets; a value it can't read is skipped. */
function numberDecls(block: string): Omit<NumberRule, "chain" | "specificity" | "order"> {
  const out: Omit<NumberRule, "chain" | "specificity" | "order"> = {};
  for (const decl of block.split(";")) {
    const colon = decl.indexOf(":");
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    if (!prop.startsWith("number-")) continue;
    // The mark keeps its case; only `!important` and `none` are matched without it.
    const value = withoutImportant(decl.slice(colon + 1).trim());
    if (prop === "number-group" && value.toLowerCase() === "none") out.group = null;
    else if (prop === "number-group") out.group = readMark(value) ?? out.group;
    else if (prop === "number-decimal") out.decimal = readMark(value) ?? out.decimal;
    else if (prop === "number-minus") out.minus = readMark(value) ?? out.minus;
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
    ...(lang !== undefined && LANG_TAG.test(lang) ? { lang } : {}),
  };
}
