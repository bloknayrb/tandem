/**
 * Find the place in an edited `.pmd` body that made a save refuse (#2799), so
 * the user is told where it is and what to change.
 *
 * It runs only on a refusal, and decides by trying: a block is at fault if it
 * can't be saved alone, a mark is at fault if its paragraph can't be saved
 * with that mark alone on it, and the remedy named is one that made it save.
 * Reading the characters instead would guess wrong, because what a delimiter
 * stands against is what is *written* there (a link's `[`, a code span's
 * backtick), not what the editor shows.
 *
 * It walks the tree as the editor sent it, never the normalized one, so its
 * paths and offsets are the editor's. Text the disk already holds is skipped
 * at any depth: the save copies it, writable or not.
 */
import type { Html, PhrasingContent, Root, RootContent } from "mdast";
import { parseBody, readsAsDefinitions } from "./blocks.js";
import { canonicalize, keyOf } from "./canon.js";
import { mergeBody, type SaveBodyResult } from "./save.js";
import { type MarkType, PmdSaveError, type PmdSaveSpot } from "./save-error.js";

/**
 * Its own limits, well inside the save job's, so a refusal is never told as a
 * file too large. One try costs up to what the refused merge did, and the clock
 * is read between tries, so after a slow merge there is no search at all.
 */
export const LOCATE_LIMITS = { searchMs: 4_000, mergeMs: 3_000 };

/** A stretch of a block's text with one set of marks, in one link or none. */
interface Run {
  node: PhrasingContent;
  marks: MarkType[];
  link?: Extract<PhrasingContent, { type: "link" }>;
  from: number;
  to: number;
}

interface Span {
  mark: MarkType;
  from: number;
  to: number;
}

/** A paragraph, heading or table cell: what holds marks. */
export interface Leaf {
  path: number[];
  children: PhrasingContent[];
  /** The leaf holding `children` instead, as a block that can stand alone. */
  as(children: PhrasingContent[]): RootContent;
}

type Found = Omit<PmdSaveSpot, "count">;

class OutOfTime extends Error {}

/** May this block hold a link or image written by reference? Yes when in doubt. */
function mayRefer(node: RootContent | PhrasingContent): boolean {
  if ("value" in node) return node.value.includes("[");
  if (!("children" in node)) return node.type !== "break" && node.type !== "thematicBreak";
  return node.type === "link" || (node.children as RootContent[]).some(mayRefer);
}

const isMark = (type: string): type is MarkType =>
  type === "emphasis" || type === "strong" || type === "delete";

/** `mergeBody`, and on a refusal the place in the edited tree it is about. */
export function saveBody(diskBody: string, edited: Root): SaveBodyResult {
  const started = Date.now();
  try {
    return mergeBody(diskBody, edited);
  } catch (err) {
    if (!(err instanceof PmdSaveError) || err.removedDefinition) throw err;
    if (Date.now() - started > LOCATE_LIMITS.mergeMs) throw err;
    throw new PmdSaveError(false, spotOf(diskBody, edited));
  }
}

/** The refusal stands without its place, so nothing thrown here may replace it. */
function spotOf(diskBody: string, edited: Root): PmdSaveSpot | undefined {
  try {
    return locateRefusal(diskBody, edited);
  } catch (err) {
    // Its message could quote the document.
    console.error("[pmd] could not locate a refused edit:", err instanceof Error ? err.name : "");
    return undefined;
  }
}

/** Can these blocks be saved as a whole file of their own? */
export function savesAlone(blocks: RootContent[]): boolean {
  try {
    mergeBody("", { type: "root", children: blocks });
    return true;
  } catch (err) {
    if (err instanceof PmdSaveError) return false;
    throw err;
  }
}

function locateRefusal(diskBody: string, edited: Root): PmdSaveSpot | undefined {
  const definitions = definitionBlocks(edited.children);
  const until = Date.now() + LOCATE_LIMITS.searchMs;
  const saves = (block: RootContent) => {
    if (Date.now() >= until) throw new OutOfTime();
    // A link by reference reads as one only where its name is defined.
    return savesAlone(mayRefer(block) ? [...definitions, block] : [block]);
  };
  const onDisk = diskKeys(diskBody);
  const found: Found[] = [];
  let partial = false;
  try {
    const leaves = leavesOf(edited.children);
    const leafKeys = keysOf(leaves.map(whole));
    leaves.forEach((leaf, k) => {
      if (!onDisk.has(leafKeys[k]) && !saves(whole(leaf))) findIn(leaf, saves, found);
    });
    if (found.length === 0) {
      const keys = keysOf(edited.children);
      const k = edited.children.findIndex((b, i) => !onDisk.has(keys[i]) && !saves(b));
      if (k >= 0) found.push({ cause: "block", path: [k] });
    }
  } catch (err) {
    // What was found before the limit still stands.
    if (!(err instanceof OutOfTime)) throw err;
    partial = true;
  }
  return found[0] && { ...found[0], count: found.length, ...(partial ? { partial } : {}) };
}

/** Add what is wrong with a leaf that can't be saved alone, in document order, as it is found. */
function findIn(leaf: Leaf, saves: (block: RootContent) => boolean, found: Found[]): void {
  const runs = runsOf(leaf.children);
  const length = runs.at(-1)?.to ?? 0;
  const spans = spansOf(runs);
  const tryWith = (kept: Span[], spaces: number[] = []) => {
    const [block] = canonicalize([leaf.as(rebuild(runs, kept, spaces))]);
    return block !== undefined && saves(block);
  };
  const spot = (cause: PmdSaveSpot["cause"], s: Span): Found => ({
    cause,
    mark: s.mark,
    path: leaf.path,
    range: { from: s.from, to: s.to, length },
  });
  const before = found.length;
  for (const s of spans) {
    if (tryWith([s])) continue;
    if (tryWith([s], [s.from])) found.push(spot("before", s));
    else if (tryWith([s], [s.to])) found.push(spot("after", s));
    else if (tryWith([s], [s.from, s.to])) found.push(spot("around", s));
    else if (tryWith([])) found.push(spot("clash", s));
  }
  if (found.length > before) return;
  const extra = spans.find((s) => tryWith(spans.filter((x) => x !== s)));
  found.push(extra ? spot("clash", extra) : { cause: "block", path: leaf.path });
}

function runsOf(children: PhrasingContent[]): Run[] {
  const out: Run[] = [];
  let at = 0;
  const walk = (nodes: PhrasingContent[], marks: MarkType[], link?: Run["link"]) => {
    for (const node of nodes) {
      if ("children" in node) {
        const own = isMark(node.type) && !marks.includes(node.type) ? [node.type] : [];
        const inner = node.children as PhrasingContent[];
        walk(inner, [...marks, ...own], node.type === "link" ? node : link);
        continue;
      }
      const size = "value" in node ? node.value.length : 1;
      out.push({ node, marks, link, from: at, to: at + size });
      at += size;
    }
  };
  walk(children, []);
  return out;
}

/** Each unbroken stretch of each mark. */
function spansOf(runs: Run[]): Span[] {
  const out: Span[] = [];
  for (const mark of ["emphasis", "strong", "delete"] as const) {
    let open: Span | undefined;
    for (const r of runs) {
      if (!r.marks.includes(mark)) open = undefined;
      else if (open) open.to = r.to;
      else {
        open = { mark, from: r.from, to: r.to };
        out.push(open);
      }
    }
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** The leaf's content with only `kept` marks on it, and a space at each of `spaces`. */
function rebuild(runs: Run[], kept: Span[], spaces: number[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  const space = () => out.push({ type: "text", value: " " });
  for (const r of runs) {
    if (spaces.includes(r.from)) space();
    let node = r.node;
    for (const mark of r.marks) {
      const on = kept.some((s) => s.mark === mark && s.from <= r.from && r.to <= s.to);
      if (on) node = { type: mark, children: [node] };
    }
    if (r.link) node = { ...r.link, children: [node as never] };
    out.push(node);
  }
  if (spaces.includes(runs.at(-1)?.to ?? -1)) space();
  return out;
}

/**
 * A leaf's content with every mark that can be written there and no other, for
 * a copy, which may leave one off. Null when its marks are not what is wrong.
 */
export function writableMarks(leaf: Leaf): PhrasingContent[] | null {
  const runs = runsOf(leaf.children);
  const spans = spansOf(runs);
  const saves = (marks: Span[]) => savesAlone([leaf.as(rebuild(runs, marks, []))]);
  if (!saves([])) return null;
  let kept: Span[] = [];
  // By halves: a paragraph can hold hundreds, and most are not at fault.
  const add = (more: Span[]) => {
    if (more.length === 0) return;
    if (saves([...kept, ...more])) kept = [...kept, ...more];
    else if (more.length > 1) {
      add(more.slice(0, more.length >> 1));
      add(more.slice(more.length >> 1));
    }
  };
  add(spans);
  return kept.length < spans.length ? rebuild(runs, kept, []) : null;
}

/** Every paragraph, heading and table cell, in document order. */
export function leavesOf(nodes: RootContent[], prefix: number[] = []): Leaf[] {
  return nodes.flatMap((node, k): Leaf[] => {
    const path = [...prefix, k];
    switch (node.type) {
      case "paragraph":
      case "heading": {
        const as = (children: PhrasingContent[]) => ({ ...node, children });
        return [{ path, children: node.children, as }];
      }
      case "tableCell": {
        const as = (children: PhrasingContent[]): RootContent => {
          const row = { type: "tableRow" as const, children: [{ ...node, children }] };
          return { type: "table", align: [null], children: [row] };
        };
        return [{ path, children: node.children, as }];
      }
      case "blockquote":
      case "list":
      case "listItem":
      case "table":
      case "tableRow":
        return leavesOf(node.children as RootContent[], path);
      default:
        return [];
    }
  });
}

export const whole = (leaf: Leaf) => leaf.as(leaf.children);

/** In one pass: a scratch Y.Doc per block would be slow for a long document. */
const keysOf = (blocks: RootContent[]) => canonicalize(blocks).map(keyOf);

/** Everything the disk body holds that the save can copy: its blocks, and the leaves in them. */
function diskKeys(diskBody: string): Set<string> {
  const nodes = parseBody(diskBody).blocks.map((b) => b.node) as RootContent[];
  return new Set([...keysOf(nodes), ...keysOf(leavesOf(nodes).map(whole))]);
}

/** The raw blocks of link definitions, at any depth. */
function definitionBlocks(nodes: RootContent[]): Html[] {
  return nodes.flatMap((n): Html[] => {
    if (n.type === "html") return readsAsDefinitions(n.value) ? [n] : [];
    return "children" in n ? definitionBlocks(n.children as RootContent[]) : [];
  });
}
