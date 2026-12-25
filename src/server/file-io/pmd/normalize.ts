/**
 * Bring an edited body to what PMD 0.1 can hold, before it is written and
 * before the read-back compares against it.
 *
 * The editor can produce things PMD has no syntax for, or writes in only one
 * way. Each is mapped to the form the file will read back as, so an ordinary
 * edit is saved rather than refused by the read-back check:
 *
 * - an empty paragraph, and whitespace or a hard break at the edge of a
 *   paragraph, heading or cell: dropped (Markdown has no blank paragraph; a
 *   trailing `\` would read as a backslash); whitespace at a mark's edge is
 *   moved outside it, as the writer does;
 * - a mark PMD has no syntax for (underline, …): its plain text, reported;
 * - inline code holding a `|` in a table cell: plain text, reported;
 * - an image: the raw `![alt](url)` run the reader keeps images as (its title
 *   is dropped, reported as dropped formatting);
 * - a link: its title kept on one line (one holding a blank line cannot be
 *   written, so it is dropped and reported), whitespace in the URL written as
 *   `%20`, and a link with no URL written with an empty target (`<>`);
 * - an item with no box whose text starts with a link by reference `[x]`:
 *   the label is written `[x][]`, which reads the same and is no box.
 */
import type {
  BlockContent,
  Code,
  List,
  ListItem,
  Nodes,
  PhrasingContent,
  Root,
  RootContent,
  Table,
} from "mdast";
import { parseAttrBlock } from "../../../shared/pmd/attrs.js";
import { readsAsLink } from "../../../shared/pmd/inlines.js";
import { type RefMap } from "../../../shared/pmd/refs.js";
import {
  type CharTest,
  isAnySpace,
  isLineSpace,
  isSpaceOrTab,
  replaceBreakRuns,
  trimEndBy,
  trimStartBy,
} from "../../../shared/pmd/space.js";
import { blockLikeRunsAsText } from "./block-like-runs.js";
import { type ParseBodyResult, parseBody, readsAsDefinitions, VALIDITY_ONLY } from "./blocks.js";
import { canonicalize, keyOf } from "./canon.js";
import {
  type DiskReads,
  diskReads,
  endsWithShortcut,
  freshBudget,
  joinReads,
  keptRaw,
} from "./disk-runs.js";
import { breakLeadingLabel } from "./leading-label.js";
import {
  blankLinkSource,
  imageSource,
  newReport,
  pmdUrl,
  writeBlock,
  needsBlank as writerNeedsBlank,
} from "./write.js";

export interface NormalizeReport {
  droppedMarks: boolean;
  /** A raw block now reads as other blocks: the editor should reload. */
  reparsed: boolean;
  /**
   * Raw block sources the disk body holds: kept raw as they are. Read alone,
   * one may parse as other blocks (a line refused as too deep is a quote at
   * the top level), which is no edit of the user's.
   */
  diskRaw?: Set<string> | "all";
  /** The definitions of the body these blocks are in (SPEC 3.1). */
  refs: RefMap;
  /**
   * What the disk body read as. Its definitions: a link by reference that
   * read on disk but names nothing now (its definition was deleted or
   * renamed) is kept as written, so the save's read-back refuses it rather
   * than writing it as text. What its references read as (`disk-runs.ts`).
   */
  before?: DiskReads;
}

/** Where phrasing sits: a paragraph keeps line breaks; a heading or table cell is one line. */
type Place = "para" | "line" | "cell";

function cleanText(raw: string, place: Place): string {
  const value = lfOnly(raw);
  if (place !== "para") return replaceBreakRuns(value, isAnySpace, " ");
  return replaceBreakRuns(value, isLineSpace, "\n");
}

/** Edge whitespace of a mark is written outside its delimiters (`wrapMark`). */
function isSpaceOrBreak(n: PhrasingContent): boolean {
  return n.type === "break" || (n.type === "text" && /^\s*$/.test(n.value));
}

/** Move the edge whitespace of a mark's first and last text out to lead / tail. */
function splitEdgeSpace(
  kids: PhrasingContent[],
  lead: PhrasingContent[],
  tail: PhrasingContent[],
): void {
  const first = kids[0];
  if (first?.type === "text") {
    const ws = first.value.slice(
      0,
      first.value.length - trimStartBy(first.value, isAnySpace).length,
    );
    if (ws) lead.push({ type: "text", value: ws });
    kids[0] = { ...first, value: first.value.slice(ws.length) };
  }
  const last = kids[kids.length - 1];
  if (last?.type === "text") {
    const ws = last.value.slice(trimEndBy(last.value, isAnySpace).length);
    if (ws) tail.unshift({ type: "text", value: ws });
    kids[kids.length - 1] = { ...last, value: last.value.slice(0, last.value.length - ws.length) };
  }
}

/**
 * Whitespace and hard breaks at a mark's edges are written outside its
 * delimiters (`wrapMark`), so they are moved out here too: a break left
 * inside would put its `\` against the closing `*`, escaping it.
 */
function hoistEdges(mark: PhrasingContent & { children: PhrasingContent[] }): PhrasingContent[] {
  const kids = [...mark.children];
  const lead: PhrasingContent[] = [];
  const tail: PhrasingContent[] = [];
  while (kids.length > 0 && isSpaceOrBreak(kids[0])) lead.push(kids.shift() as PhrasingContent);
  while (kids.length > 0 && isSpaceOrBreak(kids[kids.length - 1])) {
    tail.unshift(kids.pop() as PhrasingContent);
  }
  splitEdgeSpace(kids, lead, tail);
  const inner = kids.filter((k) => !(k.type === "text" && k.value === ""));
  return [
    ...lead,
    ...(inner.length > 0 ? [{ ...mark, children: inner } as PhrasingContent] : []),
    ...tail,
  ];
}

function inlineCode(value: string, place: Place, report: NormalizeReport): PhrasingContent[] {
  const v = value.replace(/\r\n?|\n/g, " ");
  if (v === "") return [];
  // A `|` in a code span would split a table cell: such code is written as
  // text. Edge backticks are padded with a space by the writer, and a span's
  // closing fence on its own line keeps it from opening a code block.
  if (place === "cell" && v.includes("|")) {
    report.droppedMarks = true;
    return [{ type: "text", value: v }];
  }
  return [{ type: "inlineCode", value: v }];
}

/**
 * A link's title as the writer writes it: a line end in it, with the spaces
 * around it, is one space; a title with a blank line cannot be written.
 */
function linkTitle(title: string | null | undefined, report: NormalizeReport): string | null {
  if (!title) return null;
  if (/\n[ \t]*\n/.test(title)) {
    report.droppedMarks = true;
    return null;
  }
  return title.replace(/[ \t]*\n[ \t]*/g, " ") || null;
}

function link(n: PhrasingContent & { type: "link" }, place: Place, report: NormalizeReport) {
  const title = linkTitle(n.title, report);
  const children = phrasing(n.children, place, report, true);
  // Blank text reads back as a raw run (the reader's form), so it is one.
  if (children.every((c) => c.type === "text" && c.value.trim() === "")) {
    const text = children.map((c) => (c as { value: string }).value).join("");
    return [
      { type: "html" as const, value: blankLinkSource(n.url, text, place === "cell", title) },
    ];
  }
  const url = place === "cell" ? pmdUrl(n.url).replace(/\|/g, "%7C") : pmdUrl(n.url);
  return [{ ...n, url, title, children }];
}

/**
 * A raw run (directive, image, attribute block) is written as it is, so it
 * stays raw only if it reads back as raw. One that no longer does,
 * such as a heading's `{#id}` left in a paragraph when the heading was made
 * one, or a directive edited until it no longer parses, becomes its text.
 * A heading's own attribute block is placed by `headingChildren`.
 */
function rawRun(source: string, place: Place, report: NormalizeReport): PhrasingContent[] {
  const value = lfOnly(source);
  if (place === "line" && value.startsWith("{")) return [{ type: "html", value }];
  // Written verbatim, an unescaped pipe in a table cell would split the row;
  // as text it is escaped. (A backslash escapes the character after it.)
  if (place === "cell" && value.replace(/\\./g, "").includes("|")) {
    report.droppedMarks = true;
    return [{ type: "text", value }];
  }
  // Touching raw runs (`![a](x)![b](y)`) are one run in the editor, which
  // marks raw text alike and so merges neighbours: it stays raw if it reads
  // back as raw runs alone that join to the same text.
  const kept = keptRaw(value, report.refs, report.before);
  if (kept) return kept;
  report.droppedMarks = true;
  return [{ type: "text", value }];
}

/** An image with no URL has no PMD form (the reader needs a target): its alt text stays. */
function image(n: PhrasingContent & { type: "image" }, place: Place, report: NormalizeReport) {
  if (n.title || n.url === "") report.droppedMarks = true;
  if (n.url === "") return n.alt ? [{ type: "text" as const, value: cleanText(n.alt, place) }] : [];
  // An alt is one line wherever it sits: a line end in it is a space.
  const alt = n.alt ? replaceBreakRuns(lfOnly(n.alt), isLineSpace, " ") : n.alt;
  return [{ type: "html" as const, value: imageSource({ ...n, alt }, place === "cell") }];
}

function one(
  n: PhrasingContent,
  place: Place,
  report: NormalizeReport,
  inLink = false,
): PhrasingContent[] {
  switch (n.type) {
    case "text":
      return [{ ...n, value: cleanText(n.value, place) }];
    case "break":
      return place === "para" ? [n] : [{ type: "text", value: " " }];
    case "html":
      return rawRun(n.value, place, report);
    case "inlineCode":
      return inlineCode(n.value, place, report);
    case "image":
      return image(n, place, report);
    case "link":
      return link(n, place, report);
    case "emphasis":
    case "strong":
    case "delete":
      return hoistEdges({ ...n, children: phrasing(n.children, place, report, inLink) });
    default:
      // A mark PMD has no syntax for (underline, a footnote reference)
      // is written as its plain text.
      report.droppedMarks = true;
      if ("children" in n) {
        return phrasing(n.children as PhrasingContent[], place, report, inLink);
      }
      if ("value" in n && typeof n.value === "string") return [{ type: "text", value: n.value }];
      return [];
  }
}

function phrasing(
  nodes: PhrasingContent[],
  place: Place,
  report: NormalizeReport,
  inLink = false,
): PhrasingContent[] {
  // A link by reference (or a raw run holding a link) inside a link would be
  // the link and the outer one text, so it is written as its text, before
  // anything below respells it.
  const flat = nodes
    .flatMap((n) => one(n, place, report, inLink))
    .map((n) => {
      if (!inLink || n.type !== "html" || !readsAsLink(n.value, report.refs)) return n;
      report.droppedMarks = true;
      return { type: "text" as const, value: n.value };
    });
  // At every level, inside marks too, since a mark can span a hard break.
  const out = place === "para" ? trimAroundBreaks(flat) : flat;
  return out.map((n, k) => {
    if (n.type !== "html") return n;
    // An inline directive only starts at a `:` that does not follow a letter,
    // digit or colon (SPEC 3.3); one that now does is read, and so kept, as text.
    const prev = out[k - 1];
    if (n.value.startsWith(":") && prev?.type === "text" && /[A-Za-z0-9:]$/.test(prev.value)) {
      report.droppedMarks = true;
      return { type: "text", value: n.value };
    }
    // A link by reference written `[name]` would take a link or a `[` run
    // straight after it as its name: `[name][]` reads the same and does not.
    const next = out[k + 1];
    const takes = next?.type === "link" || (next?.type === "html" && next.value.startsWith("["));
    return takes && endsWithShortcut(n, mapsOf(report))
      ? { type: "html", value: `${n.value}[]` }
      : n;
  });
}

function mapsOf(report: NormalizeReport) {
  return report.before ? [report.refs, report.before.refs] : [report.refs];
}

/**
 * Whitespace a block edge loses. A paragraph or heading keeps other Unicode
 * whitespace (a no-break space) at its edges, since the reader strips only
 * spaces and tabs there; a table cell's text is trimmed whole (`table.ts`).
 */
function isEdgeBlank(n: PhrasingContent, ws: CharTest): boolean {
  if (n.type === "break") return true;
  return n.type === "text" && trimStartBy(n.value, ws) === "";
}

/** Edge whitespace and hard breaks of a block are not written (`writeParagraph` trims). */
function trimEdges(nodes: PhrasingContent[], cell = false): PhrasingContent[] {
  const ws = cell ? isAnySpace : isLineSpace;
  const out = [...nodes];
  while (out.length > 0 && isEdgeBlank(out[0], ws)) out.shift();
  while (out.length > 0 && isEdgeBlank(out[out.length - 1], ws)) out.pop();
  const first = out[0];
  if (first?.type === "text") out[0] = { ...first, value: trimStartBy(first.value, ws) };
  const last = out[out.length - 1];
  if (last?.type === "text") out[out.length - 1] = { ...last, value: trimEndBy(last.value, ws) };
  return trimAroundBreaks(out);
}

/** The reader drops spaces before a hard break, and a line after one starts without indentation. */
function trimAroundBreaks(nodes: PhrasingContent[]): PhrasingContent[] {
  return nodes.map((n, k) => {
    if (n.type !== "text") return n;
    let value = n.value;
    if (nodes[k + 1]?.type === "break") value = trimEndBy(value, isSpaceOrTab);
    if (nodes[k - 1]?.type === "break") value = trimStartBy(value, isSpaceOrTab);
    return value === n.value ? n : { ...n, value };
  });
}

/**
 * A heading's attribute blocks (`{#id}`, raw runs) are written last, after the
 * trimmed text and one space (`writeHeading`), since text after one would make
 * it heading text; text typed after one moves before it.
 */
const isAttrRun = (c: PhrasingContent) => c.type === "html" && c.value.startsWith("{");

/**
 * Lift `{` raw runs out of the marks around them to the heading's top level
 * (an attribute block must end the line, so inside `*…*` it would read as
 * text). A mark left empty goes. `moved` says whether anything moved.
 */
function liftAttrRuns(nodes: PhrasingContent[]): { nodes: PhrasingContent[]; moved: boolean } {
  const lifted: PhrasingContent[] = [];
  const strip = (list: PhrasingContent[]): PhrasingContent[] =>
    list.flatMap((c): PhrasingContent[] => {
      if (!("children" in c)) return [c];
      const kids = (c.children as PhrasingContent[]).filter((k) => {
        if (!isAttrRun(k)) return true;
        lifted.push(k);
        return false;
      });
      const inner = strip(kids);
      return inner.length === 0 ? [] : [{ ...c, children: inner } as PhrasingContent];
    });
  const out = strip(nodes);
  return { nodes: [...out, ...lifted], moved: lifted.length > 0 };
}

function headingChildren(nodes: PhrasingContent[], report: NormalizeReport): PhrasingContent[] {
  let base = phrasing(nodes, "line", report);
  const lift = liftAttrRuns(base);
  // Normalized again, so edge space the lift left inside a mark moves out.
  if (lift.moved) base = phrasing(lift.nodes, "line", report);
  // A heading reads one attribute block, ending the line: the first run
  // that parses whole is kept; any other `{` run is its text.
  let kept = false;
  const all = trimEdges(base).map((c): PhrasingContent => {
    if (c.type !== "html" || !c.value.startsWith("{")) return c;
    if (!kept && parseAttrBlock(c.value, 0)?.end === c.value.length) {
      kept = true;
      return c;
    }
    report.droppedMarks = true;
    return { type: "text", value: c.value };
  });
  const attrs = all.filter((c) => c.type === "html" && c.value.startsWith("{"));
  if (attrs.length === 0) return all;
  const prose = trimEdges(all.filter((c) => !attrs.includes(c)));
  const tail: PhrasingContent[] = attrs.flatMap((a, k) =>
    k === 0 ? [a] : [{ type: "text", value: " " }, a],
  );
  const out: PhrasingContent[] =
    prose.length === 0 ? tail : [...prose, { type: "text", value: " " }, ...tail];
  if (attrsReadBack(out, attrs, report.refs)) return out;
  // The reader takes the first ` {` on the line, and one inside a code span
  // or raw run (written unescaped) would hide the attribute block: it is
  // written as text instead.
  report.droppedMarks = true;
  return all.map(
    (c): PhrasingContent =>
      attrs.includes(c) ? { type: "text", value: (c as { value: string }).value } : c,
  );
}

/** Does the heading, as written, still read its attribute block back? */
function attrsReadBack(
  children: PhrasingContent[],
  attrs: PhrasingContent[],
  refs: RefMap,
): boolean {
  const line = writeBlock({ type: "heading", depth: 1, children }, newReport(refs))[0] ?? "";
  const node = parseBody(line, { refs }).blocks[0]?.node;
  const last = node?.type === "heading" ? node.children[node.children.length - 1] : undefined;
  const want = attrs.map((a) => (a as { value: string }).value).join(" ");
  return last?.type === "html" && last.value === want;
}

/**
 * An item with no box whose first paragraph starts with a link by reference
 * `[x]` (or `[X]`), kept as its raw run, then a space, a tab or the line's
 * end would read as a boxed item (SPEC 3.1, Boxes): the label is written
 * `[x][]`, which reads as the same link.
 */
function keepOffBox(item: ListItem): ListItem {
  const first = item.children[0];
  if (item.checked != null || first?.type !== "paragraph") return item;
  const [run, next] = first.children;
  if (run?.type !== "html" || !/^\[[xX]\]/.test(run.value)) return item;
  const after =
    run.value.length > 3
      ? run.value[3]
      : next === undefined || next.type === "break"
        ? ""
        : next.type === "text"
          ? next.value[0]
          : "*";
  // A soft line end (`[x]` then `\nmore`) ends the box's line too.
  if (!/^[ \t\r\n]?$/.test(after)) return item;
  const value = `${run.value.slice(0, 3)}[]${run.value.slice(3)}`;
  const children = [{ ...run, value }, ...first.children.slice(1)];
  return { ...item, children: [{ ...first, children }, ...item.children.slice(1)] };
}

/**
 * Children the writer must part with a blank line (`needsBlank` in
 * write.ts) make the item, and its list, loose.
 */
function needsBlank(children: Nodes[]): boolean {
  return children.some(
    (c, k) => k > 0 && writerNeedsBlank(children[k - 1] as BlockContent, c as BlockContent),
  );
}

/**
 * A code block as its fence can hold it. Line ends are LF (a carriage return
 * would make the file one Tandem refuses to overwrite). The reader takes the
 * language up to the first space, so anything after a space in it goes to the
 * meta; meta with no language would be read as the language, so it is
 * dropped. A backtick in the language is kept: the writer then uses a tilde
 * fence, after which an info string may hold one.
 */
function code(node: Code, report: NormalizeReport): Code {
  const value = lfOnly(node.value);
  // Edge whitespace is trimmed, as the reader trims the info string.
  let lang = (node.lang ?? "").trim();
  let meta = node.meta ?? null;
  const space = lang.search(/\s/);
  if (space !== -1) {
    const rest = lang.slice(space).trim();
    lang = lang.slice(0, space);
    meta = [rest, meta].filter((x) => x).join(" ") || null;
  }
  // The reader keeps inner meta whitespace and the writer writes it back, so
  // only line ends (a fence info string is one line) and edges change.
  if (meta !== null) meta = meta.replace(/[\r\n]/g, " ").trim() || null;
  if (!lang) meta = null;
  // Text moved from the language into meta is kept; collapsed whitespace and
  // meta with no language to carry it are lost. (A backtick in the language
  // is kept: the writer then uses a tilde fence.)
  const info = (x: (string | null | undefined)[]) =>
    x
      .map((v) => v?.trim())
      .filter((v) => v)
      .join(" ");
  if (info([lang, meta]) !== info([node.lang, node.meta])) report.droppedMarks = true;
  const out = { ...node, value, lang: lang || null, meta };
  return out;
}

/** CRLF and lone CR as LF: a carriage return makes a file Tandem will not overwrite. */
function lfOnly(s: string): string {
  return s.includes("\r") ? s.replace(/\r\n?/g, "\n") : s;
}

function block<T extends Nodes>(node: T, report: NormalizeReport, afterBox = false): T | null {
  if (node.type === "paragraph") {
    const children = blockLikeRunsAsText(
      breakLeadingLabel(trimEdges(phrasing(node.children, "para", report)), mapsOf(report)),
      report,
      afterBox,
    );
    return children.length === 0 ? null : ({ ...node, children } as T);
  }
  if (node.type === "heading")
    return { ...node, children: headingChildren(node.children, report) } as T;
  if (node.type === "tableCell") {
    return { ...node, children: trimEdges(phrasing(node.children, "cell", report), true) } as T;
  }
  if (node.type === "listItem") return listItem(node, report) as T;
  if (node.type === "code") return code(node, report) as T;
  if (node.type === "table") return table(node, report) as T;
  if (node.type === "html") {
    const raw = rawBlock(node.value, report);
    // One node per input here (the disk side lines up one for one); a raw
    // block reparsed as several is spread by `blocks`.
    return (Array.isArray(raw) ? (raw[0] ?? null) : raw) as T | null;
  }
  return "children" in node ? (container(node, report) as T | null) : node;
}

/**
 * A raw block (directive marker, `table` directive, a line PMD reads as
 * raw) is written as it is, so it stays raw only if it reads back as that one
 * raw block. One the user edited until it reads cleanly as other blocks (a
 * row attribute deleted so a table fits the editor, `* item` made `- item`)
 * becomes those blocks; one that reads as nothing clean becomes a paragraph
 * of its text; an emptied one goes, as an empty paragraph does.
 */
function rawBlock(source: string, report: NormalizeReport): Nodes | Nodes[] | null {
  const value = lfOnly(source);
  if (value.trim() === "") return null;
  if (report.diskRaw === "all" || report.diskRaw?.has(value)) return { type: "html", value };
  // Definition lines keep their indentation, which a re-read from column 0
  // could take as code (a tab inside a quote), so they are written as they are.
  if (readsAsDefinitions(value)) return { type: "html", value };
  const parsed = parseBody(value, { refs: report.refs });
  const back = parsed.blocks;
  const node = back[0]?.node;
  if (back.length === 1 && node?.type === "html" && node.value === value) {
    return { type: "html", value };
  }
  // HTML reads (as a raw block or run) but makes the file not valid PMD; it
  // still reads back, so it does not stop the reparse.
  const blocking = parsed.issues.filter((i) => !VALIDITY_ONLY.has(i.code));
  if (blocking.length === 0 && back.length > 0) {
    report.reparsed = true;
    return blocks(
      back.map((b) => b.node as Nodes),
      report,
    );
  }
  report.droppedMarks = true;
  return block({ type: "paragraph", children: [{ type: "text", value }] }, report);
}

/**
 * A table's alignment, one entry per column as the writer writes and the
 * reader reads it: a table made in the editor carries none (`[]`), which
 * reads back as `null` per column.
 */
function table(node: Table, report: NormalizeReport): Nodes | null {
  const width = node.children[0]?.children.length ?? 0;
  const align = Array.from({ length: width }, (_, k) => node.align?.[k] ?? null);
  const out = container(node, report) as Table | null;
  return out && { ...out, align };
}

function listItem(node: ListItem, report: NormalizeReport): ListItem {
  const item = keepOffBox({
    ...node,
    children: blocks(node.children, report, node.checked != null),
  });
  const children = item.children;
  // An item of one block is written with no blank line inside it, so it reads
  // back tight whatever it was before (`hasInnerBlank` in blocks.ts).
  const spread = children.length > 1 && (item.spread === true || needsBlank(children));
  return { ...item, children, spread };
}

/** The largest item number a list marker can carry (`ORDERED` in blocks.ts). */
const MAX_ITEM_NUMBER = 999_999_999;

/**
 * A numbered list whose last item would pass nine digits reads back as a
 * paragraph, so it is renumbered to end at the largest number a marker holds,
 * and the editor told to reload. `undefined` when the start can stay.
 */
function fitListStart(node: List, items: number, report: NormalizeReport): number | undefined {
  const start = node.start ?? 1;
  if (!node.ordered || start + items - 1 <= MAX_ITEM_NUMBER) return undefined;
  report.reparsed = true;
  return Math.max(0, MAX_ITEM_NUMBER - (items - 1));
}

function container(node: Nodes & { children: unknown[] }, report: NormalizeReport): Nodes | null {
  const children = blocks(node.children as Nodes[], report);
  // A list left with no items writes no lines at all. An empty quote stays:
  // it is a lone `>`, which a file can hold (the editor gives it an empty
  // paragraph, dropped above, so both sides agree).
  if (children.length === 0 && node.type === "list") return null;
  if (node.type === "list") {
    // A loose item makes its list loose too, and a list of one tight item
    // is written with no blank line, so it reads back tight.
    const looseItem = children.some((c) => (c as ListItem).spread === true);
    const spread = looseItem || (children.length > 1 && node.spread === true);
    const start = fitListStart(node as List, children.length, report);
    return { ...node, children, spread, ...(start === undefined ? {} : { start }) } as Nodes;
  }
  return { ...node, children } as Nodes;
}

/** `boxed`: the first block written goes on the line of an item's box. */
function blocks<T extends Nodes>(nodes: T[], report: NormalizeReport, boxed = false): T[] {
  const out: T[] = [];
  for (const n of nodes) {
    if (n.type === "html") {
      const raw = rawBlock(n.value, report);
      if (Array.isArray(raw)) out.push(...(raw as T[]));
      else if (raw) out.push(raw as T);
      continue;
    }
    const b = block(n, report, boxed && out.length === 0);
    if (b) out.push(b);
  }
  return out;
}

export function normalizeForPmd(
  root: Root,
  diskRaw: Set<string> | "all" | undefined,
  refs: RefMap,
  before?: DiskReads,
): { root: Root; report: NormalizeReport } {
  const report: NormalizeReport = {
    droppedMarks: false,
    reparsed: false,
    diskRaw,
    refs,
    before,
  };
  return { root: { ...root, children: blocks(root.children, report) }, report };
}

/**
 * A parsed body's blocks as the editor holds them before any edit. Marks are
 * runs of text there, so touching ones regroup: `*a*`, a hard break and `*b*`
 * are one emphasis. Normalizing moves and drops whitespace by where marks
 * start and end, so both sides of a comparison are normalized from this form.
 * Touching raw runs merge in it too, and `before` splits them again.
 */
function asHeld(disk: ParseBodyResult): { nodes: RootContent[]; before: DiskReads } {
  const nodes = disk.blocks.map((b) => b.node) as RootContent[];
  return { nodes: regroups(nodes) ? canonicalize(nodes) : nodes, before: diskReads(disk) };
}

/** Nodes with nothing to regroup but touching children of one type. */
const PLAIN = new Set(
  "paragraph heading blockquote list listItem thematicBreak code text inlineCode html".split(" "),
);

/**
 * May the editor hold these grouped other than as read? Not when they hold no
 * mark and no break, and no two runs of one type touch: the round trip, the
 * slow part of a save, then changes nothing that normalizing reads.
 */
function regroups(nodes: readonly Nodes[]): boolean {
  return nodes.some((n, k) => {
    if (!PLAIN.has(n.type)) return true;
    // A heading is one line in the editor: its line breaks become spaces.
    if (n.type === "heading" && n.children.some((c) => "value" in c && c.value.includes("\n")))
      return true;
    if ("children" in n) return regroups(n.children as Nodes[]);
    return n.type !== "code" && n.type !== "thematicBreak" && nodes[k + 1]?.type === n.type;
  });
}

/**
 * The disk side of matching: each block normalized on its own, keeping a
 * block that normalization would drop, so the result lines up one-for-one
 * with the blocks read from disk. An untouched block whose source has, say,
 * trailing whitespace must still match its normalized edited twin.
 */
export function canonicalizeDisk(disk: ParseBodyResult): RootContent[] {
  const { nodes, before } = asHeld(disk);
  // Read from disk, so every raw block in them is one the disk holds.
  const report: NormalizeReport = {
    droppedMarks: false,
    reparsed: false,
    diskRaw: "all",
    refs: disk.refs,
    before,
  };
  return canonicalize(nodes.map((n) => block(n, report) ?? n));
}

const INLINE_PARENTS = new Set([
  "paragraph",
  "heading",
  "tableCell",
  "emphasis",
  "strong",
  "link",
  "delete",
]);

/** A node's text: inline content run together, blocks separated by a space. */
function signatureOf(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; value?: unknown; children?: unknown[] };
  // Code and raw runs are marked, so text that moved into or out of a code
  // block, or a raw run (a directive, a form field) read back as plain text,
  // differs.
  if (n.type === "code" && typeof n.value === "string") {
    return `\u0001${(n as { lang?: string }).lang ?? ""}\u0002${n.value}\u0001`;
  }
  if (n.type === "html" && typeof n.value === "string") return `\u0003${n.value}\u0003`;
  // A code span too: the same characters as plain text are a lost mark.
  if (n.type === "inlineCode" && typeof n.value === "string") return `\u0007${n.value}\u0007`;
  if (typeof n.value === "string") return n.value;
  if (!Array.isArray(n.children)) return "";
  const inner = n.children.map(signatureOf).join(INLINE_PARENTS.has(n.type ?? "") ? "" : " ");
  return wrapSignature(n, inner);
}

/**
 * A list item and a quote bound their content, so a paragraph that moved
 * into or out of one (an un-indented line joining the item above) differs;
 * any other node is wrapped in its marks.
 */
function wrapSignature(n: { type?: string }, inner: string): string {
  if (n.type === "blockquote") return `\u000e${inner}\u000f`;
  if (n.type === "listItem") {
    // A box, ticked or not, is part of what the item holds.
    const checked = (n as { checked?: boolean | null }).checked;
    return `\u000e${checked == null ? "" : checked ? "\u0010x" : "\u0010 "}${inner}\u000f`;
  }
  return `${markOf(n)}${inner}${markOf(n)}`;
}

/**
 * Marks that must survive a reshape: emphasis, strong, struck text, a link and its URL, a
 * heading and its depth. Only how blocks are split or joined may differ.
 * Bulleted vs numbered is left out: whether two touching lists of different
 * kinds join is the reader's call, the same kind of change as any list merge.
 */
function markOf(n: { type?: string }): string {
  switch (n.type) {
    case "emphasis":
      return "\u0004e";
    case "strong":
      return "\u0004s";
    case "delete":
      return "\u0004d";
    case "link": {
      const l = n as { url?: string; title?: string | null };
      return `\u0005${l.url ?? ""}\u0007${l.title ?? ""}\u0005`;
    }
    case "heading":
      return `\u0006${(n as { depth?: number }).depth ?? 0}`;
    default:
      return "";
  }
}

/**
 * The words of a body, whitespace collapsed, with code blocks, raw runs and
 * inline marks (`markOf`) marked. Two
 * bodies with the same signature hold the same text in the same places, even
 * if their block structure differs (two lists merged into one, say).
 */
export function textSignature(nodes: RootContent[]): string {
  return nodes.map(signatureOf).join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Did normalizing drop marks from a top-level block the editor holds other
 * than as read from disk? A disk code span that normalizes to text is read so
 * from disk too and is not the user's loss; a mark PMD cannot hold that the
 * user added (underline on unchanged text) is, even when the bytes written
 * end up the same. Blocks are compared before normalization, as the editor
 * holds them; a block holding an edit is judged whole.
 */
export function dropsInWrittenBlock(
  edited: Root,
  diskBody: string,
  refs: RefMap,
  before: DiskReads,
): boolean {
  const diskNodes = parseBody(diskBody).blocks.map((b) => b.node) as RootContent[];
  const diskKeys = new Set(canonicalize(diskNodes).map(keyOf));
  // Judged with the disk reads, as the save normalized (with its own budget).
  const again = freshBudget(before);
  return edited.children.some((child) => {
    const one = normalizeForPmd({ type: "root", children: [child] }, undefined, refs, again);
    if (!one.report.droppedMarks) return false;
    return canonicalize([child]).some((n) => !diskKeys.has(keyOf(n)));
  });
}

/**
 * A body as the save's read-back sees it: canonical nodes, normalized.
 * `reads` is what the save's disk body read as (`savedReads`). A save reads
 * one body back up to three times (an attempt, a reshape, the last check), so
 * each is worked out once per `reads`; callers must not change the nodes.
 */
export function readBack(body: string, reads?: DiskReads): RootContent[] {
  if (!reads) return readBackAnew(body);
  const seen = readBacks.get(reads) ?? new Map<string, RootContent[]>();
  readBacks.set(reads, seen);
  const nodes = seen.get(body) ?? readBackAnew(body, reads);
  seen.set(body, nodes);
  return nodes;
}

/** What each body read back as, for as long as the save's `reads` live. */
const readBacks = new WeakMap<DiskReads, Map<string, RootContent[]>>();

function readBackAnew(body: string, reads?: DiskReads): RootContent[] {
  const parsed = parseBody(body);
  const { nodes, before: own } = asHeld(parsed);
  const before = joinReads(own, reads);
  // Read from the written body, so its raw blocks are kept as read.
  const normal = normalizeForPmd({ type: "root", children: nodes }, "all", parsed.refs, before);
  return canonicalize(normal.root.children);
}
