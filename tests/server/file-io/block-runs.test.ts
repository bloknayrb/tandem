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

  it("leaves out blocks inside a container and running heads", () => {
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
