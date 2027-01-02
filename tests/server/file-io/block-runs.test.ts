/**
 * The run matcher (ADR-063 rules 1, 3, 8; page-editing plan step 1): the
 * record's words are walked strictly through the editor's own block text,
 * and anything that does not line up drops the block rather than guess.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc } from "../../../src/server/file-io/mdast-ydoc.js";
import {
  type EditorBlocks,
  type EditorNode,
  type RunsCause,
  runsOf,
  WORD_HYPHEN,
} from "../../../src/server/file-io/pmd/block-runs.js";
import { bodyText, parseContainer } from "../../../src/server/file-io/pmd/container.js";
import { loadPmd } from "../../../src/server/file-io/pmd/file.js";
import {
  PmdLayout,
  prepareForLayout,
  wasm,
} from "../../../src/server/file-io/pmd/layout-engine.js";
import { bodyPaths } from "../../../src/server/file-io/pmd/layout-hits.js";
import { readRuns } from "../../../src/server/file-io/pmd/record-runs.js";
import { editorBlocks } from "../../../src/server/file-io/pmd-block-text.js";
import { blockText, type NeutralPart } from "../../../src/shared/pmd/block-digest.js";
import { MAX_LEAF_DEPTH, unitDigest } from "../../../src/shared/pmd/leaf-walk.js";

const HEAD = "version 1\nface f\npage 595000 842000 1\nfont 0 11000 000000\n";

function para(...parts: (string | NeutralPart)[]) {
  return blockText({
    type: "paragraph",
    attrs: {},
    parts: parts.map((p) => (typeof p === "string" ? { text: p, marks: [] } : p)),
  });
}

/** A body of one paragraph per entry, on lines 1, 3, 5, ... */
function setup(texts: string[]) {
  const body = texts.map((t) => t.replace(/\u00ad/g, "")).join("\n\n");
  const editor: EditorBlocks = {
    top: texts.map(() => ({ type: "paragraph", empty: false })),
    texts: texts.map((t) => para(t)),
  };
  return { paths: bodyPaths(body), editor };
}

const words = (ws: [number, string][]) => ws.map(([x, w]) => `${x} ${w}`).join(" ");

describe("runsOf", () => {
  it("gives each word its offset in the block's text, with the digest it was matched against", () => {
    const { paths, editor } = setup(["Hello  big world"]);
    const out = runsOf(
      `${HEAD}block 1\ntext 100000 ${words([
        [1000, "Hello"],
        [9000, "big"],
      ])}\ntext 114000 ${words([[1000, "world"]])}\n`,
      paths,
      editor,
    );
    expect(out?.faces).toEqual(["f"]);
    expect(out?.blocks).toHaveLength(1);
    const b = out!.blocks[0];
    expect(b.digest).toBe(editor.texts[0]?.digest);
    expect(b.ordinal).toBe(0);
    expect(b.runs.map((r) => r.words)).toEqual([
      [
        [0, 5, 1000, 0],
        [7, 3, 9000, 0],
      ],
      [[11, 5, 1000, 0]],
    ]);
    expect(b.firstWord).toEqual([0, 2]);
    expect([b.copies, b.copy]).toEqual([1, 0]);
  });

  it("names which copy of a repeated text each block is, from the editor's blocks", () => {
    const { paths, editor } = setup(["same", "other", "same"]);
    const rec = `${HEAD}block 1\ntext 1 1 same\nblock 3\ntext 2 1 other\nblock 5\ntext 3 1 same\n`;
    const out = runsOf(rec, paths, editor)!;
    expect(out.blocks.map((b) => [b.copies, b.copy])).toEqual([
      [2, 0],
      [1, 0],
      [2, 1],
    ]);
  });

  it("keeps a soft hyphen after a word's last letter in that word", () => {
    const { paths, editor } = setup(["ab\u00ad cd\u00ad"]);
    const b = runsOf(`${HEAD}block 1\ntext 1 1 ab 5 cd\n`, paths, editor)?.blocks[0];
    expect(b?.runs[0].words.map((w) => [w[0], w[1]])).toEqual([
      [0, 3],
      [4, 3],
    ]);
  });

  it("drops a block whose words are not where the walk expects them", () => {
    const { paths, editor } = setup(["See page 4 now"]);
    // The layout drew a page reference the editor's text does not hold.
    const rec = `${HEAD}block 1\ntext 1 ${words([
      [1, "See"],
      [2, "page"],
      [3, "7"],
      [4, "now"],
    ])}\n`;
    expect(runsOf(rec, paths, editor)?.blocks).toEqual([]);
  });

  it("drops a block whose text is not used up, or skipped over", () => {
    const { paths, editor } = setup(["one two three"]);
    const head = `${HEAD}block 1\n`;
    expect(runsOf(`${head}text 1 1 one 5 two\n`, paths, editor)?.blocks).toEqual([]);
    expect(runsOf(`${head}text 1 1 one 9 three\n`, paths, editor)?.blocks).toEqual([]);
  });

  it("matches a word split across two runs at a style change", () => {
    const { paths, editor } = setup(["break-inside: avoid"]);
    const rec = `${HEAD}block 1\ntext 1 1 break-\nfont 0 11000 ff0000\ntext 1 5000 inside: 9000 avoid\n`;
    const b = runsOf(rec, paths, editor)?.blocks[0];
    expect(b?.runs.flatMap((r) => r.words.map((w) => w[0]))).toEqual([0, 6, 14]);
    expect(b?.runs[1].colour).toBe("ff0000");
  });

  it("marks a break at a soft hyphen, and keeps offsets right after an unbroken one", () => {
    const { paths, editor } = setup(["co\u00adop hy\u00adphen end"]);
    const rec = `${HEAD}block 1\ntext 1 1 coop 9 hy-\ntext 2 1 phen 5 end\n`;
    const b = runsOf(rec, paths, editor)?.blocks[0];
    expect(b?.runs.flatMap((r) => r.words)).toEqual([
      [0, 5, 1, 0],
      [6, 3, 9, WORD_HYPHEN],
      [9, 4, 1, 0],
      [14, 3, 5, 0],
    ]);
  });

  it("takes a hard break as a separator, and drops a block with an inline image", () => {
    const top = [{ type: "paragraph", empty: false }];
    const paths = bodyPaths("a\nb");
    const br = para("a", { leaf: "hardBreak" }, "b");
    const rec = `${HEAD}block 1\ntext 1 1 a\ntext 2 1 b\n`;
    expect(runsOf(rec, paths, { top, texts: [br] })?.blocks).toHaveLength(1);
    const img = para("a", { leaf: "image" }, "b");
    expect(runsOf(rec, paths, { top, texts: [img] })?.blocks).toEqual([]);
  });

  it("allows a heading's trailing raw `{#id}`, and checks the heading's depth", () => {
    const paths = bodyPaths("## Intro {#intro}");
    const h = (level: number) =>
      blockText({
        type: "heading",
        attrs: { level },
        parts: [
          { text: "Intro ", marks: [] },
          { text: "{#intro}", marks: ["rawMarkdown"] },
        ],
      });
    const top = [{ type: "heading", empty: false }];
    const rec = `${HEAD}block 1\ntext 1 1 Intro\n`;
    expect(runsOf(rec, paths, { top, texts: [h(2)] })?.blocks).toHaveLength(1);
    expect(runsOf(rec, paths, { top, texts: [h(1)] })?.blocks).toEqual([]);
    // Any other trailing raw source is text no run covers: the block drops.
    const raw = para("end ", { text: "<!-- x -->", marks: ["rawMarkdown"] });
    const p1 = bodyPaths("end <!-- x -->");
    expect(
      runsOf(`${HEAD}block 1\ntext 1 1 end\n`, p1, {
        top: [{ type: "paragraph", empty: false }],
        texts: [raw],
      })?.blocks,
    ).toEqual([]);
  });

  it("drops a block whose runs go backwards or whose words do not move right (rule 8)", () => {
    const { paths, editor } = setup(["a b c"]);
    const back = `${HEAD}block 1\ntext 200 1 a 5 b\ntext 100 1 c\n`;
    expect(runsOf(back, paths, editor)?.blocks).toEqual([]);
    const left = `${HEAD}block 1\ntext 1 9 a 5 b 12 c\n`;
    expect(runsOf(left, paths, editor)?.blocks).toEqual([]);
  });

  it("gives no runs at all for a record the reader refuses, past the cap, or when blocks don't line up", () => {
    const { paths, editor } = setup(["a"]);
    const why: { cause?: RunsCause } = {};
    expect(runsOf(`${HEAD}block 1\nsparkle 1\n`, paths, editor, undefined, why)).toBeNull();
    expect(why.cause).toBe("refused");
    // Only the word cap is "words": the window tells the person the file is too long.
    expect(runsOf(`${HEAD}block 1\ntext 1 1 a\n`, paths, editor, 0, why)).toBeNull();
    expect(why.cause).toBe("words");
    const other: EditorBlocks = { top: [{ type: "heading", empty: false }], texts: [null] };
    expect(runsOf(`${HEAD}block 1\ntext 1 1 a\n`, paths, other, undefined, why)).toBeNull();
    expect(why.cause).toBe("refused");
    // Given runs, no cause is left behind.
    expect(runsOf(`${HEAD}block 1\ntext 1 1 a\n`, paths, editor, undefined, why)).not.toBeNull();
    expect(why).not.toHaveProperty("cause");
  });

  it("leaves out running heads, and a list the editor names no children for", () => {
    // Without `nodes` only the top level is walked (lists and quotes: below).
    const paths = bodyPaths("- item\n\nplain");
    const editor: EditorBlocks = {
      top: [
        { type: "bulletList", empty: false },
        { type: "paragraph", empty: false },
      ],
      texts: [null, para("plain")],
    };
    const rec = `${HEAD}text 1 1 Head\nblock 1\ntext 2 1 item\nblock 3\ntext 3 1 plain\n`;
    const out = runsOf(rec, paths, editor);
    expect(out?.blocks.map((b) => b.digest)).toEqual([editor.texts[1]?.digest]);
  });

  it("flags a list marker's run for the strip check, and only it", () => {
    const paths = bodyPaths("- item\n\nplain");
    const editor: EditorBlocks = {
      top: [
        { type: "bulletList", empty: false },
        { type: "paragraph", empty: false },
      ],
      texts: [null, para("plain")],
    };
    const rec = `${HEAD}text 1 1 Head\nmarker 1\ntext 2 1 1.\nblock 1\ntext 2 5 item\nblock 3\ntext 3 1 plain\n`;
    const runs = runsOf(rec, paths, editor)?.pages[0].runs;
    expect(runs?.map((r) => r.marker === true)).toEqual([false, true, false, false]);
  });
});

describe("runsOf on a laid-out sample", () => {
  it("matches most of the fidelity sample's paragraphs and headings, each word to its own text", async () => {
    const module = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));
    const src = readFileSync("tests/fixtures/pmd-fidelity/fidelity.pmd", "utf8");
    const prepared = prepareForLayout(src);
    if (!prepared.ok) throw new Error("not laid out");
    const record = new PmdLayout(module, prepared.text).record();
    const parsed = parseContainer(prepared.text);
    if (!parsed.ok) throw new Error("not a container");
    const paths = bodyPaths(bodyText(parsed.container));
    const doc = new Y.Doc();
    mdastToYDoc(doc, loadPmd(src).tree);
    const editor = editorBlocks(doc);
    const out = runsOf(record, paths, editor);
    expect(out).not.toBeNull();
    const candidates = editor.texts.filter(Boolean).length;
    expect(out!.blocks.length).toBeGreaterThan(0);
    expect(out!.blocks.length).toBeLessThanOrEqual(candidates);
    const byDigest = new Map(editor.texts.filter((t) => t).map((t) => [t!.digest, t!.text]));
    const recordWords = readRuns(record).pages.flatMap((p) => p.runs.flatMap((r) => r.words));
    let checked = 0;
    for (const b of out!.blocks) {
      const text = byDigest.get(b.digest)!;
      for (const r of b.runs)
        for (const [offset, length, x, flags] of r.words) {
          const drawn = text.slice(offset, offset + length).replace(/\u00ad/g, "");
          const rw = recordWords.find(
            (w) => w.x === x && w.text.replace(/-$/, "") === drawn.replace(/-$/, ""),
          );
          expect(rw, `${drawn} at ${x}`).toBeTruthy();
          if (flags & WORD_HYPHEN) expect(rw?.text.endsWith("-")).toBe(true);
          checked++;
        }
    }
    expect(checked).toBeGreaterThan(100);
  });
});

describe("runsOf in lists and quotes (lists-and-quotes plan, L1)", () => {
  const p = (t: string): EditorNode => ({ type: "paragraph", empty: t === "", text: para(t) });
  const box = (type: string, kids: EditorNode[]): EditorNode => ({
    type,
    empty: false,
    text: null,
    kids,
  });
  const li = (...kids: EditorNode[]) => box("listItem", kids);
  const editorOf = (nodes: EditorNode[]): EditorBlocks => ({
    top: nodes.map(({ type, empty }) => ({ type, empty })),
    texts: nodes.map((n) => n.text),
    nodes,
  });
  /** One word per line: `[line, word]`, all at x 1000 on their own baseline. */
  const rec = (lines: [number, string][], head = "") =>
    `${HEAD}${head}${lines.map(([l, w], i) => `block ${l}\ntext ${100000 + i * 14000} 1000 ${w}\n`).join("")}`;
  const digestsOf = (out: ReturnType<typeof runsOf>) => out?.blocks.map((b) => b.digest) ?? [];

  it("gives each item's paragraph its runs, under a digest that carries its containers", () => {
    const body = "- alpha\n- beta\n\nplain";
    const editor = editorOf([box("bulletList", [li(p("alpha")), li(p("beta"))]), p("plain")]);
    const out = runsOf(
      rec([
        [1, "alpha"],
        [2, "beta"],
        [4, "plain"],
      ]),
      bodyPaths(body),
      editor,
    );
    const ctx = ["bulletList", "listItem"];
    expect(digestsOf(out)).toEqual([
      unitDigest(para("alpha")!.digest, ctx),
      unitDigest(para("beta")!.digest, ctx),
      para("plain")!.digest,
    ]);
    // A top-level block keeps its text digest, so a window pairing the top level alone is unchanged.
    expect(unitDigest(para("alpha")!.digest, ctx)).not.toBe(para("alpha")!.digest);
  });

  it("walks three levels of lists and a quote in a quote", () => {
    const body = "1. one\n   - two\n     - three\n\n> > deep";
    const editor = editorOf([
      box("orderedList", [
        li(p("one"), box("bulletList", [li(p("two"), box("bulletList", [li(p("three"))]))])),
      ]),
      box("blockquote", [box("blockquote", [p("deep")])]),
    ]);
    const out = runsOf(
      rec([
        [1, "one"],
        [2, "two"],
        [3, "three"],
        [5, "deep"],
      ]),
      bodyPaths(body),
      editor,
    );
    expect(out?.blocks.map((b) => b.runs[0].words.length)).toEqual([1, 1, 1, 1]);
    expect(digestsOf(out)[3]).toBe(unitDigest(para("deep")!.digest, ["blockquote", "blockquote"]));
  });

  it("counts copies over every leaf, so the same words in two items are two copies", () => {
    const body = "- same\n- same";
    const editor = editorOf([box("bulletList", [li(p("same")), li(p("same"))])]);
    const out = runsOf(
      rec([
        [1, "same"],
        [2, "same"],
      ]),
      bodyPaths(body),
      editor,
    );
    expect(out?.blocks.map((b) => [b.copies, b.copy])).toEqual([
      [2, 0],
      [2, 1],
    ]);
  });

  it("fails closed for a container whose children are not the ones laid out", () => {
    const body = "> a\n>\n> b";
    const editor = editorOf([box("blockquote", [p("a"), box("bulletList", [li(p("x"))]), p("b")])]);
    expect(
      digestsOf(
        runsOf(
          rec([
            [1, "a"],
            [3, "b"],
          ]),
          bodyPaths(body),
          editor,
        ),
      ),
    ).toEqual([]);
    const right = editorOf([box("blockquote", [p("a"), p("b")])]);
    const kept = runsOf(
      rec([
        [1, "a"],
        [3, "b"],
      ]),
      bodyPaths(body),
      right,
    );
    expect(kept?.blocks).toHaveLength(2);
  });

  it("still pairs a quote's text when the editor holds an empty paragraph the save drops", () => {
    // Enter at a quote paragraph's end: `[a, ""]` in the editor, `> a` laid out.
    const editor = editorOf([box("blockquote", [p("a"), p("")])]);
    const out = runsOf(rec([[1, "a"]]), bodyPaths("> a"), editor);
    expect(digestsOf(out)).toEqual([unitDigest(para("a")!.digest, ["blockquote"])]);
  });

  it("checks a heading's depth inside an item", () => {
    const body = "- ## Title";
    const h = (level: number): EditorNode => ({
      type: "heading",
      empty: false,
      text: blockText({ type: "heading", attrs: { level }, parts: [{ text: "Title", marks: [] }] }),
    });
    const at = (level: number) =>
      runsOf(rec([[1, "Title"]]), bodyPaths(body), editorOf([box("bulletList", [li(h(level))])]));
    expect(at(2)?.blocks).toHaveLength(1);
    expect(at(3)?.blocks).toHaveLength(0);
  });

  it("drops every leaf of a top-level block when a run names a line that starts no block", () => {
    const body = "- alpha\n  beta\n- gamma";
    const editor = editorOf([box("bulletList", [li(p("alpha beta")), li(p("gamma"))])]);
    // Line 2 continues item 1's paragraph: the record never names it, so this is made up.
    const out = runsOf(
      rec([
        [1, "alpha"],
        [2, "beta"],
        [3, "gamma"],
      ]),
      bodyPaths(body),
      editor,
    );
    expect(digestsOf(out)).toEqual([]);
    // Named only by the lines that start blocks, the same list pairs.
    const kept = runsOf(
      rec([
        [1, "alpha"],
        [1, "beta"],
        [3, "gamma"],
      ]),
      bodyPaths(body),
      editor,
    );
    expect(kept?.blocks).toHaveLength(2);
  });

  it("leaves a container at the depth cap to the drawing", () => {
    const nest = (depth: number) => {
      let node: EditorNode = p("deep");
      let body = "deep";
      for (let d = 0; d < depth; d++) {
        node = box("blockquote", [node]);
        body = `> ${body}`;
      }
      return runsOf(rec([[1, "deep"]]), bodyPaths(body), editorOf([node]))?.blocks ?? [];
    };
    expect(nest(MAX_LEAF_DEPTH)).toEqual([]);
    expect(nest(MAX_LEAF_DEPTH - 1)).toHaveLength(1);
  });
});
