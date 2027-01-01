import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { blockRemap, syncStepMap } from "../../../src/client/editor/pmd-page-edit/block-remap";
import { docLeaves } from "../../../src/client/editor/pmd-page-edit/leaves";
import { syncStructural } from "../../../src/client/editor/pmd-page-edit/structural";

const editors: Editor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  shared = null;
});
let shared: Editor | null = null;
// One schema for both documents: nodes of two schemas are never equal.
function doc(html: string) {
  if (!shared) {
    shared = new Editor({ extensions: buildSchemaExtensions() });
    editors.push(shared);
  }
  shared.commands.setContent(html);
  return shared.state.doc;
}
const starts = (d: ReturnType<typeof doc>) => {
  const out: number[] = [];
  d.forEach((_, pos) => out.push(pos));
  return out;
};

describe("blockRemap", () => {
  it("maps unchanged blocks around a changed one, and the changed one in place", () => {
    const a = doc("<p>a</p><p>bb</p><p>c</p>");
    const b = doc("<p>a</p><p>bbbb</p><p>c</p>");
    const [p0, p1, p2] = starts(a);
    const [q0, , q2] = starts(b);
    const m = blockRemap(a, b);
    expect([m(p0), m(p1), m(p2)]).toEqual([q0, starts(b)[1], q2]);
  });

  it("follows a block inserted or removed in between, in order", () => {
    const a = doc("<p>a</p><p>x</p><p>b</p><p>c</p>");
    const b = doc("<p>a</p><p>new</p><p>b</p><p>y</p><p>c</p>");
    const pa = starts(a);
    const pb = starts(b);
    const m = blockRemap(a, b);
    // Two new blocks against one removed: the removed one is gone.
    expect(pa.map(m)).toEqual([pb[0], null, pb[2], pb[4]]);
  });

  it("maps a y-sync change as the changed blocks between the unchanged ones", () => {
    const a = doc("<p>a</p><p>bb</p><p>c</p>");
    const b = doc("<p>a</p><p>bbbbb</p><p>c</p>");
    const m = syncStepMap(a, b);
    const [p0, p1, p2] = starts(a);
    expect(m.map(p0 + 1)).toBe(starts(b)[0] + 1); // inside "a": unchanged
    expect(m.map(p2 + 1)).toBe(starts(b)[2] + 1); // inside "c": shifted
    expect(m.mapResult(p1 + 1).deleted).toBe(true); // inside the changed block
  });
});

describe("blockRemap across one changed range (Windows fault 1)", () => {
  it("keeps the first block's start when undo of Enter joins two changed blocks", () => {
    const a = doc("<p>top</p><p>Revenue grew zqx</p><p>nqv query is here</p><p>end</p>");
    const b = doc("<p>top</p><p>Revenue grew zqx query is here</p><p>end</p>");
    const pa = starts(a);
    const pb = starts(b);
    const m = blockRemap(a, b);
    // Before: two gone against one added, so neither had a place.
    expect(pa.map(m)).toEqual([pb[0], pb[1], null, pb[2]]);
  });

  it("keeps the first block of a join, but only for the two blocks' own text", () => {
    const a = doc("<p>a</p><p>xx</p><p>yy</p><p>bb</p><p>c</p>");
    // Joined, nothing else: the same block.
    expect(blockRemap(a, doc("<p>a</p><p>xxyy</p><p>bb</p><p>c</p>"))(starts(a)[1])).toBe(
      starts(a)[1],
    );
    // Joined with text of its own, or with a later block edited in the same
    // change: not the text of a join, so nothing (it flows free until the
    // layout; PR 3025 review 3, finding 1).
    expect(blockRemap(a, doc("<p>a</p><p>xxyyz</p><p>bb</p><p>c</p>"))(starts(a)[1])).toBeNull();
    expect(blockRemap(a, doc("<p>a</p><p>xxyy</p><p>bbq</p><p>c</p>"))(starts(a)[1])).toBeNull();
  });

  it("keeps the first block's start when one undo takes out two Enters", () => {
    // PR 3025 review 5, finding 2: Enter before " def" and before " ghi".
    const a = doc("<p>top</p><p>abc</p><p> def</p><p> ghi</p><p>end</p>");
    const b = doc("<p>top</p><p>abc def ghi</p><p>end</p>");
    const pa = starts(a);
    const pb = starts(b);
    expect(pa.map(blockRemap(a, b))).toEqual([pb[0], pb[1], null, null, pb[2]]);
  });

  it("keeps a list's start when one undo takes out two Enters after its last item", () => {
    // PR 3025 review 6, finding 2: the list's own breaks stay in both texts.
    const a = doc("<ul><li><p>x</p></li><li><p>abc</p></li></ul><p> def</p><p> ghi</p><p>end</p>");
    const b = doc("<ul><li><p>x</p></li><li><p>abc def ghi</p></li></ul><p>end</p>");
    // Here blocks are leaves: the last item's paragraph keeps its start.
    expect(blockRemap(a, b)(docLeaves(a)[1].pos)).toBe(docLeaves(b)[1].pos);
  });

  it("keeps it too when the undo also takes out the text typed before the Enter", () => {
    // One undo step: " zqx", Enter and "nqv" were typed together.
    const a = doc("<p>top</p><p>Revenue grew zqx</p><p>nqv query is here</p><p>end</p>");
    const b = doc("<p>top</p><p>Revenue grew query is here</p><p>end</p>");
    expect(starts(a).map(blockRemap(a, b))).toEqual([
      starts(b)[0],
      starts(b)[1],
      null,
      starts(b)[2],
    ]);
  });

  it("never gives a deleted block's place to the next when the change also edits it and both begin alike", () => {
    // PR 3025 review 3, finding 1: "The cat" deleted, "!" added to "The dog ran".
    const a = doc("<p>top</p><p>The cat</p><p>The dog ran</p><p>end</p>");
    const b = doc("<p>top</p><p>The dog ran!</p><p>end</p>");
    const m = blockRemap(a, b);
    expect([m(starts(a)[1]), m(starts(a)[2])]).toEqual([null, null]);
  });

  it("maps a block split in two by a y-sync (redo of Enter) to nothing", () => {
    // PR 3025 review 2, finding 3: told apart from an insert only by guessing.
    const a = doc("<p>top</p><p>alpha beta gamma</p><p>end</p>");
    const b = doc("<p>top</p><p>alpha beta zqx</p><p>nqv gamma</p><p>end</p>");
    expect(blockRemap(a, b)(starts(a)[1])).toBeNull();
  });

  it("never keeps a block's start for a new block inserted before it that begins alike", () => {
    // PR 3025 review 1, finding 2: one change inserts "Total fell" and edits "Tax rose".
    const a = doc("<p>top</p><p>Tax rose 4%</p><p>end</p>");
    const b = doc("<p>top</p><p>Total fell</p><p>Tax rose 5%</p><p>end</p>");
    expect(blockRemap(a, b)(starts(a)[1])).toBeNull();
  });

  it("maps a block whose first character is inside the change to nothing", () => {
    const a = doc("<p>top</p><p>xa</p><p>yb</p><p>end</p>");
    const b = doc("<p>top</p><p>zab</p><p>end</p>");
    expect(blockRemap(a, b)(starts(a)[1])).toBeNull();
  });

  it("falls through to today's matching when the documents are equal", () => {
    const a = doc("<p>a</p><p>b</p>");
    const b = doc("<p>a</p><p>b</p>");
    expect(starts(a).map(blockRemap(a, b))).toEqual(starts(b));
  });
});

describe("blockRemap and syncStepMap across a wrap (PR 3027 review 1, finding 2)", () => {
  it("maps a leaf wrapped into a quote, and the leaf after it, to their new places", () => {
    const a = doc("<p>one</p><p>two</p><p>three</p>");
    const b = doc("<p>one</p><blockquote><p>two</p></blockquote><p>three</p>");
    const [p1, p2, p3] = docLeaves(a).map((l) => l.pos);
    const n = docLeaves(b).map((l) => l.pos);
    const m = blockRemap(a, b);
    expect(m(p1)).toBe(n[0]);
    expect(m(p2)).toBe(n[1]);
    expect(m(p3)).toBe(n[2]);
    // The step covers the wrap: the last leaf moves by the two new tokens.
    expect(syncStepMap(a, b).map(p3)).toBe(n[2]);
  });

  it("keeps a leaf sunk into another item as itself, and calls the change structural", () => {
    // PR 3027 review 3, finding 2: "two" sinks under "one"; both neighbours
    // edited. It keeps its place; the layout that follows sets its column.
    const a = doc("<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>");
    const b = doc(
      "<ul><li><p>oneX</p><ul><li><p>two</p></li></ul></li><li><p>threeY</p></li></ul>",
    );
    const m = blockRemap(a, b);
    expect(docLeaves(a).map((l) => m(l.pos))).toEqual(docLeaves(b).map((l) => l.pos));
    expect(syncStructural(a, b)).toBe(true);
  });

  it("starts a y-sync change's range where the unchanged leaves end, in both documents (PR 3027 review 6, finding 2)", () => {
    const a = doc("<p>one</p><ul><li><p>two</p></li></ul><p>three</p>");
    const b = doc("<p>one</p><p>three</p>");
    const ranges: number[][] = [];
    syncStepMap(a, b).forEach((f, t, fB, tB) => ranges.push([f, t, fB, tB]));
    const end = docLeaves(a)[0].pos + docLeaves(a)[0].node.nodeSize;
    expect(ranges).toEqual([[end, docLeaves(a)[2].pos, end, docLeaves(b)[1].pos]]);
  });
});
