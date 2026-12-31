/**
 * Which raw runs a save keeps raw, judged against what the disk body reads as.
 *
 * The editor marks raw text alike, so touching raw runs merge into one, and
 * `[s]` `[t]` merged read as one link by reference, `[s][t]`, to `t`. The
 * editor is also not reloaded after a save that rewrote a reference (`[s]`
 * before a link is written `[s][]`), so the next save still holds the old
 * spelling. A run is therefore matched by what it reads as (its text and
 * target), never by its spelling, and a merged run is split back into pieces
 * that each read as a run the disk reads.
 */
import type { Nodes, PhrasingContent, Root } from "mdast";
import { matchBracket } from "../../../shared/pmd/inline-spans.js";
import { parseInlines, referenceOf } from "../../../shared/pmd/inlines.js";
import { parseDefinitions, type RefDef, type RefMap } from "../../../shared/pmd/refs.js";
import {
  directiveStep,
  keptUnread,
  type ParseBodyResult,
  type PmdBlock,
  parseBody,
  treeRefs,
} from "./blocks.js";
import { pushAll } from "./push-all.js";
import { isShortcutRef } from "./write-marks.js";

/** What the disk body read as: its definitions, and what its references read as. */
export interface DiskReads {
  refs: RefMap;
  readings: ReadonlySet<string>;
  /** The references as spelled on disk. */
  spellings: ReadonlySet<string>;
  /**
   * Each disk paragraph or heading of text and reference runs only, keyed by
   * its type and its runs' text as one string (what a reader without links
   * by reference made of it), to its runs.
   */
  legacy: ReadonlyMap<string, PhrasingContent[]>;
  /** The text of each disk paragraph or heading of plain text only. */
  texts: ReadonlySet<string>;
  /** What splitting may still cost in this pass (a run's length squared each). */
  splitBudget: { left: number };
}

type HtmlRun = { type: "html"; value: string };

/**
 * Past this a merged run is not split: each start parses the rest of the
 * run, so the cost grows with its square (about 0.2 s here at the cap).
 */
const SPLIT_MAX = 1000;

/** A split this cheap (a run of 200 characters) is not counted against the budget. */
const SPLIT_FREE = 200 * 200;

/**
 * Splitting's cost in one pass over a body: about four runs at the cap. Each
 * pass of a save (the edit, the disk side, each read-back) has its own.
 */
const SPLIT_BUDGET = 4 * SPLIT_MAX * SPLIT_MAX;

/** Raw block sources anywhere in a body, as the reader gives them. */
export function rawSources(body: string): Set<string> {
  const out = new Set<string>();
  const visit = (blocks: PmdBlock[]) => {
    for (const b of blocks) {
      if (b.kind === "leaf" && b.node.type === "html") out.add(b.node.value);
      if (b.kind === "quote") visit(b.children);
      if (b.kind === "list") for (const it of b.items) visit(it.children);
    }
  };
  visit(parseBody(body).blocks);
  return out;
}

/** What a parsed body reads as. */
export function diskReads(disk: Pick<ParseBodyResult, "blocks" | "refs">): DiskReads {
  const readings = new Set<string>();
  const spellings = new Set<string>();
  const legacy = new Map<string, PhrasingContent[]>();
  const texts = new Set<string>();
  const visit = (nodes: readonly unknown[]) => {
    for (const n of nodes) {
      noteLeaf(n as Nodes, legacy, texts);
      const r = readingOf(n as HtmlRun);
      if (r !== undefined) {
        readings.add(r);
        spellings.add((n as HtmlRun).value);
      }
      const kids = (n as { children?: unknown[] }).children;
      if (kids) visit(kids);
    }
  };
  visit(disk.blocks.map((b) => b.node));
  return {
    refs: disk.refs,
    readings,
    spellings,
    legacy,
    texts,
    splitBudget: { left: SPLIT_BUDGET },
  };
}

/**
 * What the disk body reads as under the edited definitions: what the edit,
 * the disk side of matching and the read-back all judge a merged run by. The
 * three must agree on it, or an unedited block does not match itself and is
 * written anew from a wrong split. The disk's own reading would not do: after
 * two links swap targets, one text and target stands for the other's link.
 *
 * `refs` also holds the definitions the edit removed, so that a link using one
 * is still seen (`usesRemovedDefinition`).
 */
export function savedReads(diskBody: string, refs: RefMap, before: DiskReads): DiskReads {
  const { readings, spellings } = diskReads(parseBody(diskBody, { refs }));
  return { ...before, refs: new Map([...before.refs, ...refs]), readings, spellings };
}

/**
 * `reads` with what `more` reads as added; its definitions stay its own. For
 * the read-back: a run kept whole because the disk has a link spelled so must
 * be kept whole in the written body too, though the edit removed that link.
 */
export function joinReads(reads: DiskReads, more: DiskReads | undefined): DiskReads {
  if (!more) return reads;
  return {
    ...reads,
    readings: new Set([...reads.readings, ...more.readings]),
    spellings: new Set([...reads.spellings, ...more.spellings]),
  };
}

/** Record a disk paragraph or heading for `typedDefinitions`. */
function noteLeaf(n: Nodes, legacy: Map<string, PhrasingContent[]>, texts: Set<string>): void {
  if (n.type !== "paragraph" && n.type !== "heading") return;
  let refs = 0;
  let flat = "";
  for (const c of n.children) {
    if (c.type === "text") flat += c.value;
    else if (c.type === "html" && referenceOf(c)) {
      flat += c.value;
      refs++;
    } else return;
  }
  if (refs === 0) texts.add(flat);
  else legacy.set(legacyKey(n, flat), n.children);
}

/** A reference run's text and target (an image's too), or undefined for any other run. */
function readingOf(n: HtmlRun): string | undefined {
  const r = referenceOf(n);
  if (!r) return undefined;
  const open = n.value.startsWith("!") ? 1 : 0;
  const text = n.value.slice(open + 1, matchBracket(n.value, open));
  return [open ? "!" : "", text, r.url, r.title ?? ""].join("\u0000");
}

/**
 * The raw runs to write for an editor raw run, or null when it no longer
 * reads as raw runs (it is then written as text). With no disk reads a run
 * reading as raw runs is kept whole. A body read back is judged with
 * its own and the disk's (`savedReads`).
 * The disk's readings decide only how a merged run splits: a run edited to
 * read as no run of the disk (a link's text or name changed) is kept as long
 * as it reads as raw runs under the edited definitions. With disk reads it
 * comes back as the runs it reads as, as the disk's own nodes do: whether a
 * run would start a block (`blockLikeRunsAsText`) is then judged for each
 * alike.
 */
export function keptRaw(value: string, refs: RefMap, before?: DiskReads): PhrasingContent[] | null {
  if (!before) return rawRunsOf(value, refs) ? [{ type: "html", value }] : null;
  const maps = [refs, before.refs];
  for (const m of maps) {
    const back = rawRunsOf(value, m);
    if (!back?.every((n) => onDisk(n, before))) continue;
    const pieces = splitOdd(back, maps, before);
    if (!pieces) return null;
    return html(pieces);
  }
  // A run that may need splitting but costs too much to try is written as
  // text (and the loss reported): kept whole, merged references would read
  // as fewer links than the editor shows, and the read-back cannot tell.
  if (affordable(value, before)) {
    const pieces = splitInto(value, maps, before);
    if (pieces) return html(pieces);
    const back = readsRaw(value, maps);
    return back && html(back.map((n) => n.value));
  }
  // Too long to split whole (a long image beside merged references): split
  // only its references, each at its own cost, keeping one that splits into
  // no runs of the disk (an edited link) as it reads.
  const back = readsRaw(value, maps);
  const pieces = back && splitOdd(back, maps, before);
  if (!back || !pieces) return null;
  return html(pieces);
}

/**
 * The raw runs a run reads as, under the edited definitions or else the
 * disk's. One that reads so only under the disk's uses a definition the edit
 * removed, and is kept raw so that `usesRemovedDefinition` refuses the save
 * rather than the link being written as text.
 */
function readsRaw(value: string, maps: RefMap[]): HtmlRun[] | null {
  for (const m of maps) {
    const back = rawRunsOf(value, m);
    if (back) return back;
  }
  return null;
}

/**
 * The pieces of a run whose every piece reads as a run of the disk, split
 * where a reference read the same is spelled as on no run of the disk: it may
 * be two merged whose first alone reads so (`[docs][guide]`, where both names
 * share a target). Only those references are split, each at its own cost, so
 * a long image beside one costs nothing. Null when such a reference is too
 * long to try: the run is then written as text, and the loss reported.
 */
function splitOdd(back: HtmlRun[], maps: RefMap[], before: DiskReads): string[] | null {
  const out: string[] = [];
  for (const n of back) {
    if (readingOf(n) === undefined || before.spellings.has(n.value)) out.push(n.value);
    else if (!affordable(n.value, before)) return null;
    else pushAll(out, splitInto(n.value, maps, before) ?? [n.value]);
  }
  return out;
}

/** Can splitting `value` be tried? A short run always can, so one edited link is never lost to the budget. */
function affordable(value: string, before: DiskReads): boolean {
  const cost = value.length * value.length;
  return value.length <= SPLIT_MAX && (cost <= SPLIT_FREE || before.splitBudget.left > 0);
}

/** The disk reads with splitting's budget whole again, for a second pass judged as the first. */
export function freshBudget(before: DiskReads): DiskReads {
  return { ...before, splitBudget: { left: SPLIT_BUDGET } };
}

function html(values: string[]): PhrasingContent[] {
  return values.map((value) => ({ type: "html", value }));
}

/** A run the disk reads: any run that is no reference, and a reference read the same. */
function onDisk(n: HtmlRun, before: DiskReads): boolean {
  const r = readingOf(n);
  return r === undefined || before.readings.has(r);
}

/** The raw runs this source reads back as, if it reads as raw runs alone that join to it. */
function rawRunsOf(value: string, refs: RefMap): HtmlRun[] | null {
  const back = parseInlines(value, refs).nodes;
  if (back.length === 0 || !back.every((n) => n.type === "html")) return null;
  const runs = back as HtmlRun[];
  return runs.map((n) => n.value).join("") === value ? runs : null;
}

/**
 * `value` as pieces that each read alone as one run the disk reads, if it
 * splits so. A piece starting at `i` ends where the first run read from `i`
 * ends, or after its first bracket pair (`[s]` of a merged `[s][t]`), so
 * each start costs a few parses.
 */
function splitInto(value: string, maps: RefMap[], before: DiskReads): string[] | null {
  if (value.length * value.length > SPLIT_FREE) before.splitBudget.left -= value.length ** 2;
  const one = (piece: string) =>
    maps.some((m) => {
      const back = rawRunsOf(piece, m);
      return back?.length === 1 && onDisk(back[0], before);
    });
  const ends = (i: number) => {
    const out = new Set<number>();
    const open = value[i] === "!" ? i + 1 : i;
    const close = value[open] === "[" ? matchBracket(value, open) : -1;
    if (close !== -1) out.add(close + 1);
    for (const m of maps) {
      const first = parseInlines(value.slice(i), m).nodes[0];
      if (first?.type === "html" && value.startsWith(first.value, i))
        out.add(i + first.value.length);
    }
    return out;
  };
  const best: (string[] | null)[] = [[]];
  for (let i = 0; i < value.length; i++) {
    const at = best[i];
    if (!at) continue;
    for (const j of ends(i)) {
      // The most pieces: a merged run that also reads whole is split.
      if ((best[j]?.length ?? -1) <= at.length && one(value.slice(i, j))) {
        best[j] = [...at, value.slice(i, j)];
      }
    }
  }
  return best[value.length] ?? null;
}

/**
 * Does this raw run end in a link or image by reference in its shortest
 * form (`[name]`)? The editor merges touching runs, so the reference can be
 * the last of several in one run (`[s][][t]`).
 */
export function endsWithShortcut(n: PhrasingContent | undefined, maps: RefMap[]): boolean {
  if (n?.type !== "html" || !n.value.endsWith("]")) return false;
  if (isShortcutRef(n)) return true;
  return maps.some((m) => {
    const last = parseInlines(n.value, m).nodes.at(-1);
    return last !== undefined && isShortcutRef(last) && referenceOf(last) !== undefined;
  });
}

/** Nodes whose html children are raw runs inside text, not raw blocks. */
const INLINE_PARENTS = new Set([
  "paragraph",
  "heading",
  "tableCell",
  "emphasis",
  "strong",
  "delete",
  "link",
]);

/**
 * Does an edited raw run use a definition the disk had and the edit removed?
 * A raw block (a raw table, say) reads the same before and after, so the
 * read-back cannot see its links turn to text: the save is refused, with a
 * reason that never quotes the text (save refusals reach logs and Claude).
 * Each run is read once, against the removed definitions alone; a raw block
 * the reader keeps unread, too deep (`keptUnread`), is skipped.
 */
export function usesRemovedDefinition(
  nodes: readonly unknown[],
  refs: RefMap,
  before: DiskReads,
): boolean {
  const gone: RefMap = new Map([...before.refs].filter(([k]) => !refs.has(k)));
  // `depth` counts the containers around as the reader does (`treeRefs`):
  // quotes, list items and directives, whose marker lines are raw blocks.
  const visit = (ns: readonly unknown[], inline: boolean, outer: number): boolean => {
    let depth = outer;
    return ns.some((n) => {
      const node = n as { type: string; value?: unknown; children?: unknown[] };
      if (node.type === "html" && typeof node.value === "string") {
        if (inline) return parseInlines(node.value, gone).refsUsed.length > 0;
        depth = Math.max(outer, depth + directiveStep(node.value));
        return (
          !keptUnread(node.value, depth) && parseBody(node.value, { refs: gone }).used.size > 0
        );
      }
      const inner = node.type === "blockquote" || node.type === "listItem" ? depth + 1 : depth;
      return (
        node.children !== undefined && visit(node.children, INLINE_PARENTS.has(node.type), inner)
      );
    });
  };
  return gone.size > 0 && visit(nodes, false, 0);
}

/**
 * The edited tree with plain text the disk reads as links by reference made
 * the runs and raw blocks the reader makes of it. Such text is a definition
 * typed back after a deletion, or text a session from before links by
 * reference held (only a session with unsaved edits outlives the model bump,
 * and every save re-stamps it, so the save cannot tell which): written as
 * text, it would be escaped and every link using it would break.
 *
 * - A paragraph or heading whose text is, character for character, the source
 *   of one the disk reads with reference runs gets the disk's runs.
 * - A paragraph whose leading lines are definitions the disk has, to the same
 *   target and title, gets them as a raw block, if the tree holds none of
 *   those names already (it would be a duplicate, not a lost definition).
 * - Text a disk paragraph shows as text (an escaped `\[docs\]: /a`) is left
 *   alone: it is what the user sees, not a definition.
 */
export function typedDefinitions(tree: Root, before: DiskReads): Root {
  if (before.refs.size === 0) return tree;
  const own = new Map(treeRefs(tree.children));
  const visit = (n: Nodes): Nodes[] => {
    if (n.type === "paragraph" || n.type === "heading") {
      const text = plainText(n.children);
      if (text === undefined || before.texts.has(text)) return [n];
      const runs = before.legacy.get(legacyKey(n, text));
      if (runs) return [{ ...n, children: structuredClone(runs) } as Nodes];
      return n.type === "paragraph" ? (leadingDefinitions(text, before, own, visit) ?? [n]) : [n];
    }
    if (
      n.type !== "root" &&
      n.type !== "blockquote" &&
      n.type !== "list" &&
      n.type !== "listItem"
    ) {
      return [n];
    }
    return [{ ...n, children: (n.children as Nodes[]).flatMap(visit) } as Nodes];
  };
  return visit(tree)[0] as Root;
}

/** The text of runs that are all plain text, or undefined. */
function plainText(children: readonly PhrasingContent[]): string | undefined {
  if (!children.every((c) => c.type === "text")) return undefined;
  return children.map((c) => (c as { value: string }).value).join("");
}

function legacyKey(n: { type: string; depth?: number }, text: string): string {
  return `${n.type}${n.depth ?? ""}\u0000${text}`;
}

/**
 * A text paragraph's leading definitions as a raw block, and the rest as a
 * paragraph (itself visited), or null when its first lines are not, whole,
 * definitions that each name a disk definition as it is, once, and no
 * definition the tree already holds (or an earlier paragraph gave back).
 */
function leadingDefinitions(
  text: string,
  before: DiskReads,
  own: Map<string, RefDef>,
  visit: (n: Nodes) => Nodes[],
): Nodes[] | null {
  const lines = text.split("\n");
  const read = parseDefinitions(lines.map((l) => l.replace(/^[ \t]+/, "")).join("\n"));
  if (read.defs.length === 0) return null;
  const keys = new Set(read.defs.map((d) => d.key));
  const matches = read.defs.every(({ key, def }) => {
    const d = before.refs.get(key);
    return d !== undefined && d.url === def.url && d.title === def.title && !own.has(key);
  });
  if (!matches || keys.size !== read.defs.length) return null;
  for (const k of keys) own.set(k, before.refs.get(k) as RefDef);
  const defs: Nodes = { type: "html", value: lines.slice(0, read.lines).join("\n") };
  if (read.lines === lines.length) return [defs];
  const rest = lines.slice(read.lines).join("\n");
  return [defs, ...visit({ type: "paragraph", children: [{ type: "text", value: rest }] })];
}
