import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import {
  deletesTail,
  guardSelection,
  guardTail,
  joinsHidden,
  lineEdge,
  onlyCollapsed,
  verticalTarget,
} from "../../../src/client/editor/pmd-page-edit/keys";
import type { ModelBlock } from "../../../src/shared/pmd/page-model";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    text: {},
  },
});
const p = (t: string) => schema.node("paragraph", null, t ? [schema.text(t)] : []);
// "aa bb cc" laid out on two lines: "aa bb" and "cc".
const model: ModelBlock = {
  runs: [{ face: 0, size: 10, colour: "000000", features: [], lang: null }],
  length: 8,
  drawn: 8,
  breaks: [],
  text: "aa bb cc",
  lines: [
    {
      page: 0,
      baseline: 10,
      words: [
        { from: 0, to: 2, x: 0, run: 0 },
        { from: 3, to: 5, x: 20, run: 0 },
      ],
    },
    { page: 0, baseline: 20, words: [{ from: 6, to: 8, x: 0, run: 0 }] },
  ],
};

describe("page-editing keys", () => {
  it("Home and End go to the engine line's edges", () => {
    const blocks = [{ pos: 0, model }];
    expect(lineEdge(blocks, 1 + 4, false)).toBe(1);
    expect(lineEdge(blocks, 1 + 4, true)).toBe(1 + 5); // before the break space
    expect(lineEdge(blocks, 1 + 7, false)).toBe(1 + 6);
    expect(lineEdge(blocks, 1 + 7, true)).toBe(1 + 8);
    expect(lineEdge(blocks, 40, true)).toBeNull();
  });

  // doc: [shown "one"] [hidden "two"] [shown "six"]
  const doc = schema.node("doc", null, [p("one"), p("two"), p("six")]);
  const hiddenAt = 5; // "one" is 5 wide
  const at = (pos: number, anchor = pos) =>
    EditorState.create({ doc, selection: TextSelection.create(doc, anchor, pos) });

  it("Backspace and Delete never join into a collapsed block", () => {
    expect(joinsHidden(at(11), [hiddenAt], true)).toBe(true); // start of "six"
    expect(joinsHidden(at(4), [hiddenAt], false)).toBe(true); // end of "one"
    expect(joinsHidden(at(12), [hiddenAt], true)).toBe(false); // mid-word
    expect(joinsHidden(at(11), [], true)).toBe(false);
  });

  it("keeps the caret and a forward delete out of a heading's hidden {#id}", () => {
    // [p "Ab {#x}"] [p "cd"]: drawn text ends at 3 ("Ab "), the id runs to 7.
    const d = schema.node("doc", null, [p("Ab {#x}"), p("cd")]);
    const tailed: ModelBlock = {
      ...model,
      length: 7,
      drawn: 3,
      text: "Ab {#x}",
      lines: [{ page: 0, baseline: 10, words: [{ from: 0, to: 2, x: 0, run: 0 }] }],
    };
    const blocks = [{ pos: 0, model: tailed }];
    const st = (head: number, anchor = head) =>
      EditorState.create({ doc: d, selection: TextSelection.create(d, anchor, head) });
    const sel = (tr: ReturnType<typeof guardTail>) =>
      tr && [tr.selection.anchor, tr.selection.head];
    // A click in the id: back to where the drawn text ends (position 1 + 3).
    expect(sel(guardTail(st(6), blocks, false, 2))).toEqual([4, 4]);
    // ArrowRight from the drawn end: on past the heading, into "cd".
    expect(sel(guardTail(st(5), blocks, false, 4))).toEqual([10, 10]);
    // A selection's end too; a remote change and one outside are left alone.
    expect(sel(guardTail(st(8, 2), blocks, false, 9))).toEqual([2, 4]);
    expect(guardTail(st(6), blocks, true, 2)).toBeNull();
    expect(guardTail(st(4), blocks, false, 2)).toBeNull();
    // Delete at the drawn end would take the id's first character.
    expect(deletesTail(st(4), blocks)).toBe(true);
    expect(deletesTail(st(3), blocks)).toBe(false);
    expect(deletesTail(st(4, 2), blocks)).toBe(false);
  });

  it("moves this window's caret out of a collapsed block, never a remote one", () => {
    const tr = guardSelection(at(7), [hiddenAt], false);
    expect(tr?.selection.head).toBe(11);
    expect(guardSelection(at(7), [hiddenAt], true)).toBeNull();
    expect(guardSelection(at(2), [hiddenAt], false)).toBeNull();
    // Two collapsed blocks in a row are both skipped.
    const doc2 = schema.node("doc", null, [p("one"), p("two"), p("ten"), p("six")]);
    const st2 = EditorState.create({ doc: doc2, selection: TextSelection.create(doc2, 7) });
    expect(guardSelection(st2, [5, 10], false)?.selection.head).toBe(16);
    // A backwards selection leaves towards the block before.
    expect(guardSelection(at(7, 12), [hiddenAt], false)?.selection.head).toBe(4);
  });

  it("ArrowUp/Down go to the nearest x on the engine line, across hidden blocks only", () => {
    const xAt = (pos: number) => (pos - 1) * 10; // ten px a character, in block 0
    const blocks = [{ pos: 0, model, nodeSize: 10 }];
    expect(verticalTarget(blocks, 1 + 4, 1, 40, xAt)).toBe(1 + 6); // nearest of 6..8
    expect(verticalTarget(blocks, 1 + 7, -1, 40, xAt)).toBe(1 + 4);
    expect(verticalTarget(blocks, 1 + 7, 1, 40, xAt)).toBeNull(); // no block below
    const two = [
      { pos: 0, model, nodeSize: 10 },
      { pos: 20, model, nodeSize: 10 },
    ];
    expect(verticalTarget(two, 1 + 7, 1, 0, xAt)).toBeNull(); // something drawn between
    expect(verticalTarget(two, 1 + 7, 1, 0, xAt, () => true)).toBe(21);
    expect(onlyCollapsed(doc, [5], 5, 10)).toBe(true);
    expect(onlyCollapsed(doc, [5], 0, 10)).toBe(false);
  });
});
