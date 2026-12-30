/**
 * A Markdown file's front matter as a `.pmd`'s meta section (SPEC 2.1).
 *
 * Only what meta has a place for is carried: title, authors, date and
 * language. The rest is named to the user, never dropped without a word. A
 * value the page engine would reject (a language that is no tag, a date that
 * is no day) counts as having no place: one bad meta line leaves the file
 * with no pages.
 *
 * A block that is not properties (prose between two rules has the same shape)
 * is the document's own text, and one that cannot be read is kept as code.
 */
import type { Root, RootContent } from "mdast";
import { isMap, isScalar, isSeq, type Pair, parseDocument } from "yaml";
import { startsWithProperties } from "../../../../shared/frontmatter.js";
import { withoutHiddenText } from "../../../../shared/pmd/hidden.js";
import { mdParser } from "../../md-parser.js";
import { cleanCharacters } from "./characters.js";
import { type CopyReport, count, newReport } from "./report.js";

export interface Meta {
  title?: string;
  authors: string[];
  date?: string;
  lang?: string;
}

const LANG_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;
/** A day, with or without a time. */
const DAY = /^(\d{4})-(\d{2})-(\d{2})(?:[T ][\d:.]+ ?(?:Z|[+-][\d:]+)?)?$/;
/** More authors than this are left out of the file's properties. */
const MAX_AUTHORS = 50;
const MAX_VALUE = 500;

/** One line of meta: no line ends, no controls, no empty value; `report` when it is the text's one use. */
export function metaValue(text: string, report = newReport()): string | undefined {
  const line = cleanCharacters(text, report).replace(/\s+/g, " ").trim();
  // Again, as the cut can take the end off a flag.
  const kept = withoutHiddenText([...line].slice(0, MAX_VALUE).join("")).trim();
  return kept === "" ? undefined : kept;
}

function day(text: string): string | undefined {
  const m = DAY.exec(text.trim());
  if (!m) return undefined;
  const [year, month, date] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // Day 0 of the next month is this month's last; year 0 to 99 is no year here.
  const last = month >= 1 && month <= 12 ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0;
  return year >= 100 && date >= 1 && date <= last ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
}

/** A scalar as it was written: `1.10` is a title, not 1.1. */
function scalar(node: unknown): string | undefined {
  if (!isScalar(node) || node.value === null) return undefined;
  return node.source ?? String(node.value);
}

/** `author: Ana`, a list of them, or `{ name: Ana }` in either place. */
function authorsOf(node: unknown): string[] {
  const one = (n: unknown) => scalar(isMap(n) ? n.get("name", true) : n);
  const names = (isSeq(node) ? node.items : [node]).map(one);
  return names.includes(undefined) ? [] : (names as string[]);
}

/** What an author's map says beside the name, which meta has no place for. */
function authorDetails(node: unknown): string[] {
  const maps = (isSeq(node) ? node.items : [node]).filter(isMap);
  const keys = maps.flatMap((m) => m.items.map((pair) => scalar(pair.key) ?? "?"));
  return [...new Set(keys.filter((key) => key !== "name"))];
}

function takeAuthors(meta: Meta, node: unknown, report: CopyReport): boolean {
  const names = authorsOf(node).flatMap((n) => metaValue(n, report) ?? []);
  if (names.length === 0 || meta.authors.length + names.length > MAX_AUTHORS) return false;
  meta.authors = [...meta.authors, ...names];
  return true;
}

function language(text: string): string | undefined {
  const tag = text.trim().replace(/_/g, "-");
  return LANG_TAG.test(tag) ? tag : undefined;
}

/** Whether the property has its place in `meta` now; of two alike (`Title`, `title`) the first has it. */
function take(meta: Meta, name: string, node: unknown, report: CopyReport): boolean {
  const text = scalar(node) ?? "";
  const fill = (key: "title" | "date" | "lang", value: string | undefined) => {
    if (value === undefined || meta[key] !== undefined) return false;
    meta[key] = value;
    return true;
  };
  switch (name.toLowerCase()) {
    case "title":
      // Cut short it would be another title: it is named instead.
      return fill("title", [...text].length > MAX_VALUE ? undefined : metaValue(text, report));
    case "author":
    case "authors":
      return takeAuthors(meta, node, report);
    case "date":
      return fill("date", day(text));
    case "lang":
    case "language":
      return fill("lang", language(text));
    default:
      return false;
  }
}

/** The properties of a YAML block, or null when it is not a readable map of them. */
function readYaml(source: string, report: CopyReport): Meta | null {
  const doc = parseDocument(source, { logLevel: "silent" });
  if (doc.errors.length > 0) return null;
  const meta: Meta = { authors: [] };
  const left: string[] = [];
  if (doc.contents === null) return meta;
  if (!isMap(doc.contents)) return null;
  // Read off the syntax tree, so an alias is never followed: `*a` has no scalar.
  for (const { key, value } of doc.contents.items as Pair[]) {
    const name = scalar(key);
    if (name === undefined) return null;
    if (!take(meta, name, value, report)) left.push(name);
    else if (/^authors?$/i.test(name)) {
      for (const detail of authorDetails(value)) left.push(`${name}.${detail}`);
    }
  }
  report.properties = left.map((name) => name.slice(0, 100));
  return meta;
}

type Block = { type: string; value: string; position?: { end: { offset?: number } } };

/** The front matter block `tree` starts with. The parser reads TOML too, which mdast has no type for. */
function frontMatterOf(tree: Root): Block | null {
  const first = tree.children[0] as Block | undefined;
  return first?.type === "yaml" || first?.type === "toml" ? first : null;
}

/** The document's tree, where prose between two rules at its top is prose. */
export function parseMarkdown(markdown: string): Root {
  const tree = mdParser.parse(markdown);
  const block = frontMatterOf(tree);
  if (!block || startsWithProperties(markdown)) return tree;
  // Read again with an empty line first, so it is no front matter, and one
  // before the closing rule, so it underlines no heading.
  const rest = markdown.slice(block.position?.end.offset ?? markdown.length);
  return mdParser.parse(`\n---\n\n${block.value}\n\n---\n${rest}`);
}

/** Takes the front matter off the front of `tree`, putting in its place what the page should show. */
export function takeFrontMatter(tree: Root, report: CopyReport): Meta {
  const none: Meta = { authors: [] };
  const block = frontMatterOf(tree);
  if (!block) return none;
  const { type, value } = block;
  const meta = type === "yaml" ? readYaml(value, report) : null;
  const shown: RootContent[] = meta ? [] : [{ type: "code", lang: type, value }];
  if (!meta) count(report, "front-matter-as-code");
  tree.children = [...shown, ...tree.children.slice(1)];
  return meta ?? none;
}
