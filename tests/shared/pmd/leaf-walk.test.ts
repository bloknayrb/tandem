import { describe, expect, it } from "vitest";
import {
  copiesOf,
  editorPath,
  type LeafAccess,
  leavesOf,
  MAX_LEAF_DEPTH,
  unitDigest,
} from "../../../src/shared/pmd/leaf-walk.js";

interface N {
  type: string;
  empty?: boolean;
  kids?: N[];
}
const ACCESS: LeafAccess<N> = {
  type: (n) => n.type,
  children: (n) => n.kids ?? [],
  empty: (n) => !!n.empty,
};
const p = (empty = false): N => ({ type: "paragraph", empty });
const box = (type: string, ...kids: N[]): N => ({ type, kids });

describe("leavesOf", () => {
  it("gives a document without lists its top-level blocks, with no context", () => {
    const top = [p(), { type: "table" }, p()];
    expect(leavesOf(top, ACCESS).map((l) => [l.path, l.context])).toEqual([
      [[0], []],
      [[1], []],
      [[2], []],
    ]);
  });

  it("walks lists, items and quotes, outermost container first", () => {
    const top = [box("orderedList", box("listItem", p(), box("blockquote", p())))];
    expect(leavesOf(top, ACCESS).map((l) => [l.path, l.context])).toEqual([
      [
        [0, 0, 0],
        ["orderedList", "listItem"],
      ],
      [
        [0, 0, 1, 0],
        ["orderedList", "listItem", "blockquote"],
      ],
    ]);
  });

  it("stops at the depth cap, leaving the container as one capped leaf", () => {
    let node = p();
    for (let d = 0; d < MAX_LEAF_DEPTH + 2; d++) node = box("blockquote", node);
    const leaves = leavesOf([node], ACCESS);
    expect(leaves).toHaveLength(1);
    expect(leaves[0].capped).toBe(true);
    expect(leaves[0].path).toHaveLength(MAX_LEAF_DEPTH);
  });
});

describe("unitDigest and copiesOf", () => {
  it("keeps a top-level digest as it is and tells containers apart", () => {
    expect(unitDigest("abc", [])).toBe("abc");
    const a = unitDigest("abc", ["bulletList", "listItem"]);
    expect(a).not.toBe("abc");
    expect(a).not.toBe(unitDigest("abc", ["orderedList", "listItem"]));
    expect(a).toBe(unitDigest("abc", ["bulletList", "listItem"]));
  });

  it("groups each digest's leaves in document order, skipping non-candidates", () => {
    expect([...copiesOf(["x", null, "y", "x"])]).toEqual([
      ["x", [0, 3]],
      ["y", [2]],
    ]);
  });
});

describe("editorPath", () => {
  const doc = [box("blockquote", p(), p(true), box("bulletList", box("listItem", p()))), p()];
  const nested = new Map([
    ["0", ["paragraph", "bulletList"]],
    ["0.1", ["listItem"]],
    ["0.1.0", ["paragraph"]],
  ]);

  it("maps a laid-out path through each container, past an empty paragraph the save drops", () => {
    expect(editorPath([0, 1, 0, 0], doc, [0, 1], nested, ACCESS)?.path).toEqual([0, 2, 0, 0]);
    expect(editorPath([1], doc, [0, 1], nested, ACCESS)?.path).toEqual([1]);
  });

  it("answers null when a container's laid-out children are not its own, or are not described", () => {
    const wrong = new Map(nested).set("0", ["paragraph", "table"]);
    expect(editorPath([0, 1, 0, 0], doc, [0, 1], wrong, ACCESS)).toBeNull();
    expect(editorPath([0, 1, 0, 0], doc, [0, 1], new Map(), ACCESS)).toBeNull();
    expect(editorPath([1, 0], doc, [0, 1], nested, ACCESS)).toBeNull(); // a paragraph holds no blocks
  });

  it("maps each container once over a document's calls", () => {
    const memo = new Map<string, number[] | null>();
    editorPath([0, 0], doc, [0, 1], nested, ACCESS, memo);
    editorPath([0, 1, 0, 0], doc, [0, 1], nested, ACCESS, memo);
    expect([...memo.keys()]).toEqual(["0", "0.1", "0.1.0"]);
  });
});
