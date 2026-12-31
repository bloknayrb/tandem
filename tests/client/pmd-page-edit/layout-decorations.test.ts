import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { prefixOf } from "../../../src/client/editor/pmd-page-edit/block-ids";
import { PE_FREE } from "../../../src/client/editor/pmd-page-edit/decoration-specs";
import {
  type AppliedLayout,
  layoutSpecs,
  mapRuns,
  modelsFor,
  PE_FLOW,
  toDecorationSet,
  topBlocks,
} from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import { type PmNodeLike, type RunBlock, textOfNode } from "../../../src/client/utils/pmd-runs";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

function editor(html: string): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, content: html, extensions: buildSchemaExtensions() });
  editors.push(e);
  return e;
}

/** An answer block for top-level block `i`: one line, each word at 50 px steps. */
function answer(e: Editor, i: number, ordinal: number): RunBlock {
  const { node } = topBlocks(e.state.doc)[i];
  const t = textOfNode(node as unknown as PmNodeLike)!;
  const words: [number, number, number, number][] = [];
  for (const m of t.text.matchAll(/\S+/g))
    words.push([m.index, m[0].length, words.length * 50_000, 0]);
  return {
    ordinal,
    digest: t.digest,
    copies: 1,
    copy: 0,
    align: null,
    runs: [
      {
        page: 0,
        baseline: 20_000 * (i + 1),
        face: 0,
        size: 11_000,
        colour: "000000",
        features: [],
        lang: null,
        right: null,
        words,
      },
    ],
  };
}

function apply(e: Editor): AppliedLayout {
  const blocks = [answer(e, 0, 0), answer(e, 1, 1)];
  return { key: "k", blocks, models: modelsFor(e.state.doc, blocks) };
}

describe("layoutSpecs", () => {
  it("marks every block but the paired ones, which the default rule draws", () => {
    const e = editor("<p>one two</p><p>three four</p><p>five</p>");
    const applied = apply(e);
    const specs = layoutSpecs(e.state.doc, applied, new Map());
    const nodes = specs.filter((s) => s.type === "node");
    expect(nodes.map((n) => [n.from, n.classes])).toEqual([
      [topBlocks(e.state.doc)[2].pos, [PE_FREE]],
    ]);
    // Paired blocks still get their pieces.
    expect(specs.some((s) => s.type === "inline" && s.from < topBlocks(e.state.doc)[1].pos)).toBe(
      true,
    );
    expect(() => toDecorationSet(e.state.doc, specs)).not.toThrow();
  });

  it("an edited block flows the browser's way and keeps its runs' fonts only", () => {
    const e = editor("<p>one two</p><p>three four</p>");
    const applied = apply(e);
    const second = topBlocks(e.state.doc)[1].pos;
    e.commands.insertContentAt(second + 3, "x");
    const flowing = new Map([
      [prefixOf(applied, 0) as string, topBlocks(e.state.doc)[0].pos],
      [prefixOf(applied, 1) as string, second],
    ]);
    const specs = layoutSpecs(e.state.doc, applied, flowing);
    const atSecond = specs.filter((s) => (s.type === "widget" ? s.at : s.from) >= second);
    expect(atSecond.some((s) => s.type === "node" && s.classes.includes(PE_FLOW))).toBe(true);
    expect(atSecond.every((s) => s.kind === "run" || s.kind === "block")).toBe(true);
    // The first block is untouched and still fully drawn.
    expect(specs.some((s) => s.type === "inline" && s.kind === "gap" && s.from < second)).toBe(
      true,
    );
  });

  it("a collapsed block a flowing start mapped onto stays collapsed", () => {
    // A remote join of a paired block into the unpaired block before it: the
    // drawing shows that block's text, so drawing it again would show it twice.
    const e = editor("<p>one two</p><p>three four</p><p>five</p>");
    const applied = apply(e);
    e.commands.insertContentAt(topBlocks(e.state.doc)[1].pos + 3, "x"); // pe1 no longer pairs
    const third = topBlocks(e.state.doc)[2].pos;
    const specs = layoutSpecs(
      e.state.doc,
      applied,
      new Map([[prefixOf(applied, 1) as string, third]]),
      [third],
    );
    expect(specs.filter((s) => (s.type === "widget" ? s.at : s.from) >= third)).toEqual([]);
  });

  it("a block whose model was refused gets nothing", () => {
    const e = editor("<p>one two</p><p>three four</p>");
    const applied = apply(e);
    const models = new Map(applied.models);
    models.set(1, null);
    const specs = layoutSpecs(e.state.doc, { ...applied, models }, new Map());
    expect(specs.filter((s) => s.type === "node")).toHaveLength(1);
  });
});

describe("mapRuns", () => {
  const run = (from: number, to: number, first = false) => ({
    type: "inline" as const,
    from,
    to,
    classes: ["pmd-pe-run", `pe0-r${from}`],
    kind: "run" as const,
    inclusiveEnd: true,
    ...(first ? { inclusiveStart: true } : {}),
  });
  // Text typed at `at`, `len` long: positions after it move, one at it moves by assoc.
  const typed = (at: number, len: number) => (p: number, assoc: number) =>
    p > at || (p === at && assoc > 0) ? p + len : p;

  it("text typed at a block's start joins its first run, not the forced black (plan 4.4 §3)", () => {
    const out = mapRuns([run(1, 4, true), run(4, 8)], typed(1, 2));
    expect(out.map((r) => [r.from, r.to])).toEqual([
      [1, 6],
      [6, 10],
    ]);
  });

  it("keeps an emptied block's first run at zero length, so typing grows it again", () => {
    const gone = (p: number) => (p > 1 ? Math.max(1, p - 7) : p);
    const out = mapRuns([run(1, 4, true), run(4, 8)], gone);
    expect(out.map((r) => [r.from, r.to])).toEqual([[1, 1]]);
    const again = mapRuns(out, typed(1, 3));
    expect(again.map((r) => [r.from, r.to])).toEqual([[1, 4]]);
  });

  it("a first run that starts after the block's start does not take text typed before it", () => {
    // As in a paired block, whose decoration is inclusive at its start only from offset 0.
    const out = mapRuns([run(3, 6), run(6, 8)], typed(3, 2));
    expect(out.map((r) => [r.from, r.to])).toEqual([
      [5, 8],
      [8, 10],
    ]);
  });
});
