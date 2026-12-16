/**
 * Property test for the PMD comment remap (PR 1b, Fable finding 1).
 *
 * The generator builds a document, puts comments on it, and makes the edits
 * itself, so it knows where every comment's passage really is afterwards (its
 * block and its character offset). The oracle then reads the saved comments
 * section and checks each anchor against that truth, not against the remap's
 * own idea of it:
 * - a kept quote is on a block with the tracked text, at the tracked offset,
 *   and that offset is the quote's first occurrence there (no retargeting);
 * - a comment whose quoted passage survives, and is unique in both bodies,
 *   is never lost (split and merge included);
 * - a comment on a block that survives text-identical and unique keeps it;
 * - the save reads back as the edit, or refuses, and repairs nothing.
 *
 * Quotes are both unique marker tokens and shared words, so the "second
 * 12%" class of bug can be generated. A failure prints its seed.
 */
import type { Root } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { attrValue, parseAttrBlock } from "../../src/server/file-io/pmd/attrs.js";
import { type PmdBlock, parseBody } from "../../src/server/file-io/pmd/blocks.js";
import { canonicalize } from "../../src/server/file-io/pmd/canon.js";
import { bodyText, parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { textSignature } from "../../src/server/file-io/pmd/normalize.js";
import { PmdSaveError } from "../../src/server/file-io/pmd/save.js";

type Kind = "p" | "h" | "q" | "li" | "t";

interface Blk {
  uid: number;
  kind: Kind;
  text: string;
}

interface Cmt {
  id: string;
  uid: number;
  offset: number;
  quote?: string;
  highlight: boolean;
  /** The edit destroyed the passage (or, for an unquoted comment, the block). */
  lost: boolean;
  /** Other blocks an unquoted comment may fairly end on (both halves of a split). */
  alt?: number[];
  /** Its passage on disk, for the one accepted limit (see `ontoOldText`). */
  disk: { text: string; index: number };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SHARED = [
  "revenue",
  "costs",
  "up",
  "12%",
  "growth",
  "the",
  "plan",
  "sales",
  "team",
  "budget",
];
const KINDS: Kind[] = ["p", "p", "p", "p", "h", "q", "li", "t"];

class Gen {
  private next = 0;
  readonly rnd: () => number;
  constructor(seed: number) {
    this.rnd = mulberry32(seed);
  }
  int(n: number): number {
    return Math.floor(this.rnd() * n);
  }
  pick<T>(xs: T[]): T {
    return xs[this.int(xs.length)];
  }
  uid(): number {
    return this.next++;
  }
  text(): string {
    const words = [`MK${this.next}x${this.int(1000)}`];
    const n = 3 + this.int(5);
    for (let k = 0; k < n; k++) words.splice(this.int(words.length + 1), 0, this.pick(SHARED));
    return words.join(" ");
  }
  block(kind?: Kind): Blk {
    return { uid: this.uid(), kind: kind ?? this.pick(KINDS), text: this.text() };
  }
}

/** The SPEC 2.4 passage text a block of this kind has, and where its own text starts in it. */
function passage(b: Blk): { text: string; prefix: number } {
  return b.kind === "t" ? { text: `H\n${b.text}`, prefix: 2 } : { text: b.text, prefix: 0 };
}

function blockSource(b: Blk): string {
  switch (b.kind) {
    case "h":
      return `## ${b.text}`;
    case "q":
      return `> ${b.text}`;
    case "li":
      return `- ${b.text}`;
    case "t":
      return `| H |\n|---|\n| ${b.text} |`;
    default:
      return b.text;
  }
}

/** The body and the line each block starts on. */
function render(blocks: Blk[]): { body: string; lineOf: Map<number, number> } {
  const lineOf = new Map<number, number>();
  const parts: string[] = [];
  let line = 1;
  for (const b of blocks) {
    lineOf.set(b.uid, line);
    const src = blockSource(b);
    parts.push(src);
    line += src.split("\n").length + 1;
  }
  return { body: parts.join("\n\n"), lineOf };
}

function commentLine(c: Cmt, at: number): string {
  const quote = c.quote === undefined ? "" : ` quote="${c.quote}"`;
  if (c.highlight) return `:: comment {#${c.id} at=${at}${quote}}`;
  return `::: comment {#${c.id} at=${at}${quote} by=A}\nNote.\n:::`;
}

function container(body: string, comments: string[]): string {
  const section = comments.length ? `%PMD:comments\n${comments.join("\n")}\n` : "";
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${section}%PMD:end\n`;
}

function editorTree(text: string): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  return yDocToMdast(doc);
}

/** Passage text of the innermost block starting on `line` of a body, if it has one. */
function passageAt(body: string, line: number): string | undefined {
  let found: string | undefined;
  let start = false;
  const visit = (blocks: PmdBlock[]) => {
    for (const b of blocks) {
      if (b.lines[0].abs === line) {
        start = true;
        found = b.kind === "leaf" ? (b.cells?.join("\n") ?? b.text) : undefined;
      }
      if (b.kind === "quote") visit(b.children);
      if (b.kind === "list") for (const it of b.items) visit(it.children);
    }
  };
  visit(parseBody(body).blocks);
  return start ? found : undefined;
}

function countIn(texts: string[], q: string): number {
  let n = 0;
  for (const t of texts) for (let i = t.indexOf(q); i !== -1; i = t.indexOf(q, i + 1)) n++;
  return n;
}

// --- Edits, each tracking every comment's passage. ---------------------------

type Edit = (g: Gen, blocks: Blk[], cmts: Cmt[]) => string | null;

function loseOn(cmts: Cmt[], uid: number, keep: (c: Cmt) => boolean = () => false) {
  for (const c of cmts) if (c.uid === uid && !keep(c)) c.lost = true;
}

const insert: Edit = (g, blocks) => {
  blocks.splice(g.int(blocks.length + 1), 0, g.block());
  return "insert";
};

const remove: Edit = (g, blocks, cmts) => {
  const [b] = blocks.splice(g.int(blocks.length), 1);
  loseOn(cmts, b.uid);
  return "delete";
};

const retype: Edit = (g, blocks, cmts) => {
  const b = g.pick(blocks);
  b.text = g.rnd() < 0.5 ? g.text() : g.text().replace(/MK\S+/, "MKnew");
  // An unquoted comment stays on its block, whatever it now says.
  loseOn(cmts, b.uid, (c) => c.quote === undefined);
  return "retype";
};

const move: Edit = (g, blocks) => {
  const [b] = blocks.splice(g.int(blocks.length), 1);
  blocks.splice(g.int(blocks.length + 1), 0, b);
  return "move";
};

const duplicate: Edit = (g, blocks) => {
  const k = g.int(blocks.length);
  blocks.splice(g.int(blocks.length + 1), 0, { ...blocks[k], uid: g.uid() });
  return "duplicate";
};

const append: Edit = (g, blocks) => {
  const b = g.pick(blocks);
  b.text = `${b.text} ${g.pick(SHARED)} more`;
  return "append";
};

const prepend: Edit = (g, blocks, cmts) => {
  const b = g.pick(blocks);
  const add = `${g.pick(SHARED)} first `;
  b.text = add + b.text;
  for (const c of cmts) if (c.uid === b.uid) c.offset += add.length;
  return "prepend";
};

const split: Edit = (g, blocks, cmts) => {
  const ks = blocks.flatMap((b, k) => (b.kind === "p" ? [k] : []));
  if (ks.length === 0) return null;
  const k = g.pick(ks);
  const b = blocks[k];
  const spaces = [...b.text.matchAll(/ /g)].map((m) => m.index as number);
  if (spaces.length === 0) return null;
  const at = g.pick(spaces);
  const second: Blk = { uid: g.uid(), kind: "p", text: b.text.slice(at + 1) };
  for (const c of cmts) {
    // Any piece of a split block is fair for an unquoted comment on it.
    if (c.quote === undefined && (c.uid === b.uid || c.alt?.includes(b.uid))) {
      c.alt = [...(c.alt ?? []), second.uid];
    }
    if (c.uid !== b.uid) continue;
    const end = c.offset + (c.quote?.length ?? 0);
    if (c.quote === undefined || end <= at) continue;
    if (c.offset > at) {
      c.uid = second.uid;
      c.offset -= at + 1;
    } else c.lost = true;
  }
  b.text = b.text.slice(0, at);
  blocks.splice(k + 1, 0, second);
  return "split";
};

const merge: Edit = (g, blocks, cmts) => {
  const ks = blocks.flatMap((b, k) => (b.kind === "p" && blocks[k + 1]?.kind === "p" ? [k] : []));
  if (ks.length === 0) return null;
  const k = g.pick(ks);
  const [a, b] = [blocks[k], blocks[k + 1]];
  for (const c of cmts) {
    if (c.uid !== b.uid) continue;
    c.uid = a.uid;
    c.offset += a.text.length + 1;
  }
  a.text = `${a.text} ${b.text}`;
  blocks.splice(k + 1, 1);
  return "merge";
};

/** Delete the block a shared-word comment is on, and edit another block holding the same word. */
const deleteOneEditTwin: Edit = (_g, blocks, cmts) => {
  const c = cmts.find((x) => x.quote !== undefined && !x.lost && !x.quote.startsWith("MK"));
  if (!c?.quote) return null;
  const quote = c.quote;
  const twin = blocks.find((b) => b.uid !== c.uid && b.text.includes(quote));
  if (!twin) return null;
  const k = blocks.findIndex((b) => b.uid === c.uid);
  if (k === -1) return null;
  loseOn(cmts, c.uid);
  blocks.splice(k, 1);
  twin.text = `${twin.text}, says Sam`;
  return "delete-one-edit-twin";
};

const EDITS: Edit[] = [
  insert,
  remove,
  retype,
  move,
  duplicate,
  append,
  prepend,
  split,
  split,
  merge,
  merge,
  deleteOneEditTwin,
];

// --- One case. ----------------------------------------------------------------

interface Outcome {
  edits: string[];
  wrong: string[];
  lostWhileAlive: number;
  saved: boolean;
}

function makeComments(g: Gen, blocks: Blk[]): Cmt[] {
  const cmts: Cmt[] = [];
  for (const b of blocks) {
    const n = 1 + g.int(2);
    for (let k = 0; k < n; k++) {
      const id = `c${cmts.length}`;
      const disk = { text: passage(b).text, index: -1 };
      if (g.rnd() < 0.25) {
        cmts.push({ id, uid: b.uid, offset: 0, highlight: false, lost: false, disk });
        continue;
      }
      const words = b.text.split(" ");
      const quote =
        g.rnd() < 0.5 ? (words.find((w) => w.startsWith("MK")) as string) : g.pick(words);
      const offset = b.text.indexOf(quote);
      disk.index = passage(b).text.indexOf(quote);
      cmts.push({ id, uid: b.uid, offset, quote, highlight: g.rnd() < 0.3, lost: false, disk });
    }
  }
  return cmts;
}

function savedComments(text: string): {
  body: string;
  byId: Map<string, { at?: string; quote?: string }>;
} {
  const parsed = parseContainer(text);
  if (!parsed.ok) throw new Error("saved file is not a container");
  const byId = new Map<string, { at?: string; quote?: string }>();
  const section = parsed.container.sections.find((s) => s.name === "comments");
  for (const line of section?.lines ?? []) {
    const m = /^(?::::|::) comment (\{.*)$/.exec(line);
    const block = m ? parseAttrBlock(m[1], 0) : null;
    const id = block ? /#(\w+)/.exec(m?.[1] ?? "")?.[1] : undefined;
    if (!block || id === undefined) continue;
    byId.set(id, { at: attrValue(block, "at"), quote: attrValue(block, "quote") });
  }
  return { body: bodyText(parsed.container), byId };
}

/**
 * The accepted limit the plan names: when a block is edited and a new block
 * (a copy) now holds its old text, unique, the comment goes to that text. It
 * is the passage the comment named, so it is not counted as wrong.
 */
function ontoOldText(
  c: Cmt,
  out: { quote?: string },
  there: string | undefined,
  ctx: { final: Map<number, Blk>; diskUids: Set<number> },
): boolean {
  if (there !== c.disk.text) return false;
  const onNew = [...ctx.final.values()].some(
    (b) => !ctx.diskUids.has(b.uid) && passage(b).text === there,
  );
  return onNew && (out.quote === undefined || there.indexOf(out.quote) === c.disk.index);
}

function judge(
  c: Cmt,
  out: { at?: string; quote?: string } | undefined,
  ctx: {
    body: string;
    final: Map<number, Blk>;
    diskUids: Set<number>;
    diskTexts: string[];
    newTexts: string[];
  },
  o: Outcome,
): void {
  const tracked = ctx.final.get(c.uid);
  const exp = tracked ? passage(tracked) : undefined;
  const alive =
    !c.lost &&
    exp !== undefined &&
    (c.quote === undefined || exp.text.indexOf(c.quote) === exp.prefix + c.offset);
  if (out?.at !== undefined) {
    const there = passageAt(ctx.body, Number(out.at));
    if (ontoOldText(c, out, there, ctx)) return;
    if (out.quote !== undefined) {
      // A block deleted and a new one typed in its place cannot be told from
      // a block reworded in place: a quote that holds there is accepted.
      const ontoNew = [...ctx.final.values()].some(
        (b) => !ctx.diskUids.has(b.uid) && passage(b).text === there,
      );
      if (!alive && ontoNew && there?.includes(out.quote)) return;
      if (!alive || there !== exp?.text) o.wrong.push(`${c.id}: quote kept on the wrong block`);
      else if (there.indexOf(out.quote) !== exp.prefix + c.offset)
        o.wrong.push(`${c.id}: quote names another passage`);
    } else if (c.quote === undefined && exp !== undefined && there !== undefined) {
      const fair = [c.uid, ...(c.alt ?? [])].flatMap((u) => {
        const b = ctx.final.get(u);
        return b ? [passage(b).text] : [];
      });
      if (!fair.includes(there)) o.wrong.push(`${c.id}: unquoted comment on the wrong block`);
    }
    return;
  }
  if (!alive) return;
  const uniqueQuote =
    c.quote !== undefined &&
    c.quote.length >= 3 &&
    countIn(ctx.diskTexts, c.quote) === 1 &&
    countIn(ctx.newTexts, c.quote) === 1;
  const uniqueBlock =
    c.quote === undefined &&
    exp !== undefined &&
    ctx.newTexts.filter((t) => t === exp.text).length === 1 &&
    ctx.diskTexts.filter((t) => t === exp.text).length === 1;
  if (uniqueQuote || uniqueBlock) o.lostWhileAlive++;
}

function runCase(seed: number): Outcome {
  const g = new Gen(seed);
  const size = g.rnd() < 0.15 ? 21 + g.int(6) : 8 + g.int(7);
  const blocks = Array.from({ length: size }, () => g.block());
  const cmts = makeComments(g, blocks);
  const disk = render(blocks);
  const diskTexts = blocks.map((b) => passage(b).text);
  const lines = cmts.map((c) => commentLine(c, disk.lineOf.get(c.uid) as number));
  const diskFile = container(disk.body, lines);

  const edited = blocks.map((b) => ({ ...b }));
  const steps = 1 + g.int(3);
  const o: Outcome = { edits: [], wrong: [], lostWhileAlive: 0, saved: false };
  for (let k = 0; k < steps && edited.length > 1; k++) {
    const done = g.pick(EDITS)(g, edited, cmts);
    if (done) o.edits.push(done);
  }
  const tree = editorTree(container(render(edited).body, []));

  let saved: ReturnType<typeof savePmd>;
  try {
    saved = savePmd(diskFile, tree);
  } catch (e) {
    if (e instanceof PmdSaveError) return o;
    throw e;
  }
  o.saved = true;
  const back = canonicalize(loadPmd(saved.text).tree.children);
  if (textSignature(back) !== textSignature(canonicalize(tree.children))) {
    o.wrong.push("saved body does not read back as the edit");
  }
  for (const n of saved.notices) {
    if (n.kind === "comments-remapped" && (n.counts.invariantRepairs ?? 0) > 0) {
      o.wrong.push(`invariantRepairs ${n.counts.invariantRepairs}`);
    }
  }
  const { body, byId } = savedComments(saved.text);
  if (process.env.PMD_FUZZ_SEED === String(seed)) {
    console.error(`DISK\n${diskFile}\nEDITED\n${render(edited).body}\nSAVED\n${saved.text}`);
    console.error(JSON.stringify(cmts));
  }
  const final = new Map(edited.map((b) => [b.uid, b]));
  const ctx = {
    body,
    final,
    diskUids: new Set(blocks.map((b) => b.uid)),
    diskTexts,
    newTexts: edited.map((b) => passage(b).text),
  };
  for (const c of cmts) judge(c, byId.get(c.id), ctx, o);
  return o;
}

describe("PMD comment remap, property test", () => {
  it("puts every comment on its tracked passage or explicitly loses it", () => {
    const failures: string[] = [];
    let saves = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const o = runCase(seed);
      if (o.saved) saves++;
      if (o.wrong.length > 0 || o.lostWhileAlive > 0) {
        const what = [...o.wrong, `lost while alive ${o.lostWhileAlive}`].join("; ");
        failures.push(`seed ${seed} (${o.edits.join(", ")}): ${what}`);
      }
    }
    if (process.env.PMD_FUZZ_DEBUG) console.error(failures.join("\n"));
    expect(failures.slice(0, 10)).toEqual([]);
    // The generator must mostly produce saves, or the oracle checks nothing.
    expect(saves).toBeGreaterThan(900);
    // 1000 full save round trips: well past the default per-test timeout on a
    // loaded runner, so the budget is this test's own.
  }, 120_000);
});
