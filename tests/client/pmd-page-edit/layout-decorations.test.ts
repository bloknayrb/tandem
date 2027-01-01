import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { strutReach } from "../../../src/client/editor/pmd-page-edit/apply-layout";
import { prefixOf } from "../../../src/client/editor/pmd-page-edit/block-ids";
import { PE_FREE } from "../../../src/client/editor/pmd-page-edit/decoration-specs";
import {
  type AppliedLayout,
  collapsesAt,
  layoutSpecs,
  leadOf,
  mapRuns,
  modelsFor,
  PE_FLOW,
  reachable,
  toDecorationSet,
  topBlocks,
  unsupportedStarts,
} from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import {
  columnClass,
  flowClass,
  textClass,
} from "../../../src/client/editor/pmd-page-edit/page-sheet";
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

describe("modelsFor: a block that starts above, or too little below, the one placed before it (fault 6)", () => {
  /** Top-level block `i` answered on `page` with its one line at `baseline` (1/1000 pt). */
  function at(e: Editor, i: number, page: number, baseline: number): RunBlock {
    const a = answer(e, i, i);
    return { ...a, runs: [{ ...a.runs[0], page, baseline }] };
  }

  it("leaves a second column's block to the drawing, and keeps the next one that is below", () => {
    const e = editor("<p>one</p><p>two</p><p>three</p>");
    // 11 pt is 14.7 px; a line at 20 pt, then one above it, then one 30 pt below.
    const blocks = [at(e, 0, 0, 20_000), at(e, 1, 0, 10_000), at(e, 2, 0, 50_000)];
    const models = modelsFor(e.state.doc, blocks);
    expect(models.get(0)).not.toBeNull();
    expect(models.get(1)).toBeNull();
    expect(models.get(2)).not.toBeNull();
  });

  it("compares pages first, and a block's own font size raises the bound", () => {
    const e = editor("<p>one</p><p>two</p>");
    expect(modelsFor(e.state.doc, [at(e, 0, 1, 90_000), at(e, 1, 0, 95_000)]).get(1)).toBeNull();
    expect(
      modelsFor(e.state.doc, [at(e, 0, 0, 90_000), at(e, 1, 1, 10_000)]).get(1),
    ).not.toBeNull();
    // 12 pt below: enough for 11 pt text (14.7 px < 16 px), not for a 24 px strut.
    const near = [at(e, 0, 0, 20_000), at(e, 1, 0, 32_000)];
    expect(modelsFor(e.state.doc, near).get(1)).not.toBeNull();
    expect(modelsFor(e.state.doc, near, () => 24).get(1)).toBeNull();
    // A size that can't be read counts as none.
    expect(modelsFor(e.state.doc, near, () => Number.NaN).get(1)).not.toBeNull();
    expect(modelsFor(e.state.doc, near, () => 0).get(1)).not.toBeNull();
  });

  // PR 3010 review 4: a line's size is not a bar; body text 20 pt under a
  // 24 pt heading stays placed. A line at or above the one before is not.
  it("reachable: only a line at or above the last, or the strut, refuses", () => {
    const e = editor("<p>one</p><p>two</p>");
    const models = modelsFor(e.state.doc, [at(e, 0, 0, 20_000), at(e, 1, 0, 40_000)]);
    const [a, b] = [models.get(0)!, models.get(1)!];
    const big = { ...a, runs: [{ ...a.runs[0], size: 30 }] };
    expect(reachable(a, b, () => Number.NaN)).toBe(true);
    expect(reachable(big, b, () => Number.NaN)).toBe(true);
    const level = modelsFor(e.state.doc, [at(e, 0, 0, 20_000), at(e, 1, 0, 20_000)]);
    expect(level.get(1)).toBeNull();
  });

  // PR 3006 review 3: 10 pt on 12 pt leading (16 px apart) under a 17 px
  // editor font stays placed; the strut's measured reach, not its size, counts.
  it("reachable: the strut's reach counts, not the editor's font size", () => {
    const e = editor("<p>one</p><p>two</p>");
    const models = modelsFor(e.state.doc, [at(e, 0, 0, 20_000), at(e, 1, 0, 32_000)]);
    const [a, b] = [models.get(0)!, models.get(1)!];
    const tight = {
      ...a,
      runs: [{ ...a.runs[0], size: 10 }],
    };
    const next = { ...b, runs: [{ ...b.runs[0], size: 10 }] };
    const gap = next.lines[0].baseline - tight.lines[0].baseline;
    expect(gap).toBeCloseTo(16, 0);
    // A common face (ascent 0.93, descent 0.24 of the size) at 17 px.
    const reach = strutReach(17, 0.93 * 17, 0.24 * 17);
    expect(reach).toBeCloseTo(10.1, 1);
    expect(reachable(tight, next, () => reach)).toBe(true);
    expect(reachable(tight, next, () => 17)).toBe(false);
    // A face whose descent reaches past its ascent needs more below too.
    expect(strutReach(10, 5, 6)).toBeCloseTo(5, 5);
  });
});

describe("collapsesAt", () => {
  it("names exactly the blocks unsupportedStarts names, without working out prefixes", () => {
    const e = editor(
      "<p>one two</p><p>three four</p><p>five</p><p></p><ul><li><p>six</p></li></ul>",
    );
    const applied = apply(e);
    const doc = e.state.doc;
    const collapsed = new Set(unsupportedStarts(doc, applied));
    for (const t of topBlocks(doc))
      expect(collapsesAt(doc, applied, t.pos)).toBe(collapsed.has(t.pos));
    expect(collapsed.size).toBe(2);
  });
});

describe("layoutSpecs", () => {
  it("marks every block but the paired ones, which the default rule draws", () => {
    const e = editor("<p>one two</p><p>three four</p><p>five</p>");
    const applied = apply(e);
    const specs = layoutSpecs(e.state.doc, applied, new Map());
    const nodes = specs.filter((s) => s.type === "node");
    // A new textblock takes the column of the paired block before it (R18),
    // and with text in it that block's face and pitch (Windows fault 2).
    const before = prefixOf(applied, 1) as string;
    expect(nodes.map((n) => [n.from, n.classes])).toEqual([
      [topBlocks(e.state.doc)[2].pos, [PE_FREE, columnClass(before), textClass(before)]],
    ]);
    // Paired blocks still get their pieces.
    expect(specs.some((s) => s.type === "inline" && s.from < topBlocks(e.state.doc)[1].pos)).toBe(
      true,
    );
    expect(() => toDecorationSet(e.state.doc, specs)).not.toThrow();
  });

  it("an empty textblock after a paired one takes its column but not its face (Windows fault 2)", () => {
    const e = editor("<p>one two</p><p>three four</p><p></p>");
    const applied = apply(e);
    const nodes = layoutSpecs(e.state.doc, applied, new Map()).filter((s) => s.type === "node");
    // Its height at apply stays the editor's: a page pitch there could move the lines below.
    expect(nodes.map((n) => [n.from, n.classes])).toEqual([
      [topBlocks(e.state.doc)[2].pos, [PE_FREE, columnClass(prefixOf(applied, 1) as string)]],
    ]);
  });

  it("a heading after a paired heading of its level takes its column but not its face", () => {
    // PR 3025 review 2, finding 2: `-t` lets the browser synthesize, which
    // would fake the heading's weight over a face already bold.
    const e = editor("<h2>one two</h2><h2>three four</h2><h2>five</h2>");
    const applied = apply(e);
    const nodes = layoutSpecs(e.state.doc, applied, new Map()).filter((s) => s.type === "node");
    expect(nodes.map((n) => [n.from, n.classes])).toEqual([
      [topBlocks(e.state.doc)[2].pos, [PE_FREE, columnClass(prefixOf(applied, 1) as string)]],
    ]);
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
    const prefix = prefixOf(applied, 1) as string;
    expect(
      atSecond.some(
        (s) =>
          s.type === "node" && s.classes.includes(PE_FLOW) && s.classes.includes(flowClass(prefix)),
      ),
    ).toBe(true);
    expect(
      atSecond.every((s) => s.kind === "run" || s.kind === "block" || s.kind === "break"),
    ).toBe(true);
    // Line 0's spacer only, kept at its height: the block stays where its first line was.
    const breaks = atSecond.filter((s) => s.kind === "break");
    expect(breaks.map((s) => s.type === "widget" && [s.key, s.at])).toEqual([
      [`${prefix}-s0`, second + 1],
    ]);
    // The first block is untouched and still fully drawn.
    expect(specs.some((s) => s.type === "inline" && s.kind === "gap" && s.from < second)).toBe(
      true,
    );
  });

  it("a joined block gets one spacer and one flow class, from the prefix placed first (R17)", () => {
    const e = editor("<p>one two</p><p>three four</p>");
    const applied = apply(e);
    const a = prefixOf(applied, 0) as string;
    const b = prefixOf(applied, 1) as string;
    expect(leadOf(applied, [b, a])).toBe(a);
    // Joined by Backspace: both prefixes now flow at the first block.
    const second = topBlocks(e.state.doc)[1].pos;
    e.commands.deleteRange({ from: second - 1, to: second + 1 });
    const first = topBlocks(e.state.doc)[0].pos;
    const specs = layoutSpecs(
      e.state.doc,
      applied,
      new Map([
        [a, first],
        [b, first],
      ]),
    );
    const breaks = specs.filter((s) => s.kind === "break");
    expect(breaks.map((s) => s.type === "widget" && s.key)).toEqual([`${a}-s0`]);
    const flowNodes = specs.filter(
      (s) => s.type === "node" && s.classes.some((c) => c.endsWith("-f")),
    );
    expect(flowNodes.map((s) => s.type === "node" && s.classes)).toEqual([[PE_FLOW, flowClass(a)]]);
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
