/**
 * Unsaved edits from before document model revision 11, put in today's form.
 *
 * Spec 73abfee changed which characters make a marked-up piece of text, a box
 * line or a definition. A session with unsaved edits outlives such a change
 * (`session/manager.ts`), and then holds as plain text what the file has as a
 * raw run, or the other way around. Saved as it stands, every such block would
 * look edited, and its `:` and `{` would be escaped. So the document says that
 * it is one of those (`Y_MAP_PMD_OLDER_FORMS`), until it is read from its file
 * again, and every save, page view and comparison starts here (a restored backup
 * of an older version's unsaved edits says so too, as it holds the same text):
 *
 * - blocks that read the same as blocks of the file, but for what is text and
 *   what is raw, become the file's;
 * - in a block that was edited, text that is the source of a raw run of the
 *   file becomes that run, and a raw run in a cell loses the backslashes
 *   before its `|`, which are no part of it now.
 *
 * Never for another document: there a typed `::: note` is text. Nor here for what
 * the older rules took for a raw run as well, since that as text was typed: what
 * the session itself still holds as one, or what is plain enough for every version
 * (`ALWAYS_RAW`).
 */
import type { Nodes, PhrasingContent, Root, RootContent } from "mdast";
import { parseInlines } from "../../../shared/pmd/inlines.js";
import { NO_REFS } from "../../../shared/pmd/refs.js";
import { isSpaceOrTab, trimBlanks, trimEndBy } from "../../../shared/pmd/space.js";
import { pipesPlain } from "../../../shared/pmd/table.js";
import type { YDocRoot } from "../pmd-older-mark.js";
import type { ParseBodyResult, PmdBlock } from "./blocks.js";
import { canonicalize, keyOf } from "./canon.js";
import { pushAll } from "./push-all.js";

/** Attributes with no escape, no single quote and no dot in a name. */
const PLAIN_ATTRS = String.raw`\{(?:(?:[#.][\w:-]+|[a-z][\w-]*=(?:"[^"\\&|\n]*"|[\w.:/#=-]+))(?: +|(?=\})))*\}`;
const PLAIN_LABEL = String.raw`\[[^[\]{}\\&|\x60\n]*\]`;

/** A box line, a directive or a heading's attributes, so plain that every version read it as one. */
const ALWAYS_RAW = new RegExp(
  `^(?::::|:{2,3} [a-z][a-z0-9-]*(?: ${PLAIN_ATTRS})?|` +
    `:[a-z][a-z0-9-]*(?:${PLAIN_LABEL}(?:${PLAIN_ATTRS})?|${PLAIN_ATTRS})|${PLAIN_ATTRS})$`,
);

/** What the session holds as raw runs, so what its version read as such. */
function heldRaw(root: Root): Set<string> {
  const held = new Set<string>();
  const visit = (n: Nodes): void => {
    if (n.type === "html") held.add(n.value).add(pipesPlain(n.value));
    else if ("children" in n) n.children.forEach(visit);
  };
  visit(root);
  return held;
}

/** What `raw` reads as when its first character only stands for itself, as text it once was. */
function asText(raw: string): PhrasingContent[] {
  return parseInlines(`\\${raw}`, NO_REFS).nodes;
}

/** A text's raw runs are taken as their source (false), or read as text (true). */
function inlineKey(nodes: readonly Nodes[], read: boolean): string {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.type === "text") out.push(n.value);
    else if (n.type === "html") {
      const raw = pipesPlain(n.value);
      out.push(read ? inlineKey(asText(raw), false) : raw);
    } else if (n.type === "break") {
      // The blanks before it go, in however many texts they are.
      let last = "";
      while (last === "" && out.length > 0) last = trimEndBy(out.pop() as string, isSpaceOrTab);
      out.push(last, `${BREAK}\n`);
    } else if ("children" in n) {
      const { children, position: _, ...own } = n;
      out.push(`\u0002${JSON.stringify(own)}${inlineKey(children, read)}\u0003`);
    } else out.push(`\u0002${keyOf(n)}\u0003`);
  }
  return out.join("");
}

/** Ends a line that a hard break ended, or would if it were text. */
const BREAK = "\u0001";
const withoutBreak = (key: string): string => (key.endsWith(BREAK) ? key.slice(0, -1) : key);

/** A raw block as a paragraph would hold it: each line without the blanks at its ends. */
function asLines(raw: string): string {
  const line = (l: string): string => trimBlanks(l) + (l.endsWith("  ") ? BREAK : "");
  return raw.split("\n").map(line).join("\n");
}

/** A block's text as `inlineKey` gives it. Null for a list or quote, whose blocks are seen alone. */
function blockKey(node: Nodes, read: boolean): string | null {
  if (node.type === "paragraph" || node.type === "html") {
    if (node.type === "paragraph") return inlineKey(node.children, read);
    return inlineKey([{ ...node, value: asLines(node.value) }], read);
  }
  if (node.type !== "heading" && node.type !== "table") return null;
  const depth = node.type === "heading" ? node.depth : "";
  return `\u0004${node.type}${depth}${inlineKey(node.children, read)}`;
}

/** Blocks of the file with no blank line between them, by their lines. */
interface FileRun {
  keys: [string, string];
  node: RootContent;
  next?: FileRun;
}

/**
 * The blocks of the file, wherever they are, by the first line of each way to
 * read them. `disk` are their canonical nodes.
 */
function fileRuns(
  blocks: readonly PmdBlock[],
  disk: readonly RootContent[],
): Map<string, FileRun[]> {
  const byLine = new Map<string, FileRun[]>();
  const visit = (siblings: readonly PmdBlock[], nodes: readonly Nodes[]): void => {
    let before: FileRun | undefined;
    siblings.forEach((b, k) => {
      const node = nodes[k] as RootContent | undefined;
      if (b.kind === "quote") visit(b.children, childrenOf(node));
      if (b.kind === "list")
        b.items.forEach((item, i) => visit(item.children, childrenOf(childrenOf(node)[i])));
      const key = node ? blockKey(node, false) : null;
      if (!node || key === null) {
        before = undefined;
        return;
      }
      const run: FileRun = { keys: [key, blockKey(node, true) ?? key], node };
      if (before && b.gap === 0) before.next = run;
      for (const line of new Set(run.keys.map(firstLine))) {
        const same = byLine.get(line);
        if (same) same.push(run);
        else byLine.set(line, [run]);
      }
      before = run;
    });
  };
  visit(blocks, disk);
  return byLine;
}

const childrenOf = (n: Nodes | undefined): readonly Nodes[] =>
  n && "children" in n ? n.children : [];

const firstLine = (key: string): string => withoutBreak(key.split("\n", 1)[0]);

/** Blocks that read alike are all the same to an edit, so a few are enough to look at. */
const MAX_ALIKE = 8;

/**
 * How many of the edited blocks from `at` on are, together, which blocks of the
 * file: one for one, one that the file has as several, or the other way around.
 */
function sameAsFile(
  keys: readonly ([string, string] | null)[],
  at: number,
  runs: ReadonlyMap<string, FileRun[]>,
  wasRaw: (raw: string) => boolean,
): { count: number; nodes: RootContent[] } | null {
  const mine = keys[at];
  if (!mine) return null;
  for (const way of [0, 1] as const) {
    for (const start of runs.get(firstLine(mine[way]))?.slice(0, MAX_ALIKE) ?? []) {
      for (const theirs of [0, 1] as const) {
        const found = stepped(keys, at, way, start, theirs);
        if (found && !(found.count === 1 && isOneRun(found.nodes, wasRaw))) return found;
      }
    }
  }
  return null;
}

const isOneRun = (
  [node, ...more]: readonly RootContent[],
  wasRaw: (raw: string) => boolean,
): boolean => more.length === 0 && node.type === "html" && wasRaw(node.value);

/** Each step compares all the text so far, so their number is held. */
const MAX_TOGETHER = 200;

/** Both sides taken block by block, the shorter one next, until they are equal or differ. */
function stepped(
  keys: readonly ([string, string] | null)[],
  at: number,
  way: 0 | 1,
  start: FileRun,
  theirs: 0 | 1,
): { count: number; nodes: RootContent[] } | null {
  let a = keys[at]?.[way] ?? "";
  let b = start.keys[theirs];
  let count = 1;
  let run = start;
  const nodes = [run.node];
  while (withoutBreak(a) !== withoutBreak(b)) {
    if (count + nodes.length > MAX_TOGETHER) return null;
    if (a.length < b.length) {
      const more = keys[at + count]?.[way];
      if (more === undefined || !b.startsWith(`${a}\n`)) return null;
      a += `\n${more}`;
      count++;
    } else {
      if (!run.next || !a.startsWith(`${b}\n`)) return null;
      run = run.next;
      b += `\n${run.keys[theirs]}`;
      nodes.push(run.node);
    }
  }
  return { count, nodes };
}

/** What a raw run was as text, if it was nothing else. */
function textOfRun(raw: string): string | null {
  const nodes = asText(raw);
  return nodes.every((n) => n.type === "text")
    ? nodes.map((n) => (n as { value: string }).value).join("")
    : null;
}

/** The file's raw runs, by the first characters of the text each was. Longest first. */
type Runs = Map<string, [text: string, raw: string][]>;
const START = 2;

function rawRuns(root: readonly Nodes[], wasRaw: (raw: string) => boolean): Runs {
  const texts = new Map<string, string>();
  const visit = (n: Nodes, inText: boolean): void => {
    if (n.type === "html") {
      if (!inText || wasRaw(n.value)) return;
      for (const text of [n.value, textOfRun(n.value)]) {
        if (text && text.length > START && !texts.has(text)) texts.set(text, n.value);
      }
    } else if ("children" in n) {
      const holdsText = n.type !== "root" && n.type !== "blockquote" && n.type !== "listItem";
      for (const c of n.children) visit(c, holdsText && n.type !== "list");
    }
  };
  for (const n of root) visit(n, false);
  const out: Runs = new Map();
  for (const entry of [...texts].sort((a, b) => b[0].length - a[0].length)) {
    const start = entry[0].slice(0, START);
    const same = out.get(start);
    if (same) same.push(entry);
    else out.set(start, [entry]);
  }
  return out;
}

/** How many runs of the file are tried at one place of a text. */
const MAX_TRIED = 50;

/** A text of an edited block, with each run of the file in it raw again. */
function withRuns(value: string, runs: Runs): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  let from = 0;
  for (let i = 0; i < value.length; i++) {
    const tried = runs.get(value.slice(i, i + START))?.slice(0, MAX_TRIED);
    const run = tried?.find(([text]) => value.startsWith(text, i));
    if (!run) continue;
    if (i > from) out.push({ type: "text", value: value.slice(from, i) });
    out.push({ type: "html", value: run[1] });
    from = i + run[0].length;
    i = from - 1;
  }
  if (from === 0) return value === "" ? [] : [{ type: "text", value }];
  if (from < value.length) out.push({ type: "text", value: value.slice(from) });
  return out;
}

/** The run of the file that `raw` and the start of the text after it are, as an entry of `runs`. */
function longerRun(raw: string, text: string, runs: Runs): [string, string] | undefined {
  const tried = runs.get(raw.slice(0, START))?.slice(0, MAX_TRIED);
  return tried?.find(
    ([whole]) =>
      whole.length > raw.length &&
      whole.startsWith(raw) &&
      text.startsWith(whole.slice(raw.length)),
  );
}

function editedBlock<T extends Nodes>(node: T, runs: Runs, inCell = false): T {
  if (!("children" in node)) return node;
  const cell = inCell || node.type === "tableCell";
  const children: Nodes[] = [];
  // What a longer run took of the text after it.
  let taken = 0;
  node.children.forEach((c: Nodes, k) => {
    if (c.type === "text") {
      pushAll(children, withRuns(c.value.slice(taken), runs));
      taken = 0;
    } else if (c.type === "html") {
      const value = cell ? pipesPlain(c.value) : c.value;
      const next = node.children[k + 1];
      const longer = next?.type === "text" ? longerRun(value, next.value, runs) : undefined;
      if (longer) taken = longer[0].length - value.length;
      children.push({ ...c, value: longer?.[1] ?? value });
    } else children.push(editedBlock(c, runs, cell));
  });
  return { ...node, children };
}

/**
 * `edited` as a session of today would hold it, if the document says that it is
 * an older one. `resplit`: some text is now in more blocks than the editor shows,
 * or in fewer.
 */
export function fromOlderForms(
  edited: YDocRoot,
  disk: ParseBodyResult,
): { root: Root; resplit: boolean } {
  if (edited.data?.pmdOlderForms === undefined) return { root: edited, resplit: false };
  const { blocks } = disk;
  const canon = canonicalize(blocks.map((b) => b.node as RootContent));
  const asOnDisk = new Set<string>();
  const note = (n: Nodes): void => {
    asOnDisk.add(keyOf(n));
    if (n.type === "blockquote" || n.type === "list" || n.type === "listItem")
      n.children.forEach(note);
  };
  canon.forEach(note);
  const runs = fileRuns(blocks, canon);
  let resplit = false;
  const held = heldRaw(edited);
  const wasRaw = (raw: string): boolean => ALWAYS_RAW.test(raw) || held.has(raw);
  const raw = rawRuns(canon, wasRaw);
  const siblings = (nodes: readonly RootContent[]): RootContent[] => {
    const same = nodes.map((n) => asOnDisk.has(keyOf(n)));
    const keys = nodes.map((n, k): [string, string] | null => {
      const key = same[k] ? null : blockKey(n, false);
      return key === null ? null : [key, blockKey(n, true) ?? key];
    });
    const out: RootContent[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const found = sameAsFile(keys, i, runs, wasRaw);
      if (found) {
        pushAll(out, structuredClone(found.nodes));
        i += found.count - 1;
        if (found.count !== found.nodes.length) resplit = true;
      } else if (same[i]) out.push(n);
      else if (n.type === "blockquote" || n.type === "list" || n.type === "listItem") {
        out.push({ ...n, children: siblings(n.children) } as RootContent);
      } else out.push(editedBlock(n, raw));
    }
    return out;
  };
  const root: Root = { type: "root", children: siblings(edited.children) };
  return { root, resplit };
}
