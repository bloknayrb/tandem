import { splitBlock } from "@tiptap/pm/commands";
import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { describe, expect, it } from "vitest";
import { trimSoftEdges, withSoftEdges } from "../../../src/client/editor/pmd-page-edit/soft-edges";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    hard: { group: "inline", inline: true },
    code: { group: "block", content: "text*", code: true },
    text: { group: "inline" },
  },
});
const p = (...c: (string | "BR")[]) =>
  schema.node(
    "paragraph",
    null,
    c.map((x) => (x === "BR" ? schema.node("hard") : schema.text(x))),
  );
const texts = (s: EditorState) => s.doc.children.map((c) => c.textContent);

/** Enter at `at` (a doc position), then the trim, as the plugin runs it. */
function enter(doc: ReturnType<typeof schema.node>, at: number, meta?: unknown) {
  let state = EditorState.create({ doc, selection: TextSelection.create(doc, at) });
  let root = state.tr;
  splitBlock(state, (tr) => {
    root = tr;
  });
  if (meta !== undefined) root.setMeta(ySyncPluginKey, meta);
  state = state.apply(root);
  const trim = trimSoftEdges([root], state);
  return { state: trim ? state.apply(trim) : state, trimmed: trim !== null };
}

describe("trimSoftEdges", () => {
  const doc = schema.node("doc", null, [p("one.\ntwo.")]);
  it("takes the line end off the new block's start (Enter before it)", () => {
    const r = enter(doc, 5);
    expect(texts(r.state)).toEqual(["one.", "two."]);
    // The caret stays at the new block's start.
    expect(r.state.selection.head).toBe(r.state.doc.child(0).nodeSize + 1);
  });
  it("takes it off the old block's end (Enter after it)", () => {
    expect(texts(enter(doc, 6).state)).toEqual(["one.", "two."]);
  });
  it("leaves a line end between words, and blocks the edit did not touch", () => {
    const two = schema.node("doc", null, [p("\nfar"), p("a b.\nc d.")]);
    const r = enter(two, 9);
    expect(texts(r.state)).toEqual(["\nfar", "a ", "b.\nc d."]);
    expect(r.trimmed).toBe(false);
  });
  it("never trims a synced or undone change", () => {
    expect(enter(doc, 5, {}).trimmed).toBe(false);
    expect(enter(doc, 5, { isUndoRedoOperation: true }).trimmed).toBe(false);
  });
  it("cuts a block of line ends only once, and only in its own text", () => {
    const d = schema.node("doc", null, [p("x\n\n")]);
    expect(texts(enter(d, 2).state)).toEqual(["x", ""]);
    const br = schema.node("doc", null, [p("a\n", "BR", "\nb")]);
    // Enter at the start: the new block holds the line ends round the break.
    expect(texts(enter(br, 1).state)).toEqual(["", "a\n\nb"]);
  });
  it("leaves a code block's line ends: each is a real line (PR 3027 review 20, finding 2)", () => {
    const d = schema.node("doc", null, [schema.node("code", null, [schema.text("foo")])]);
    const state = EditorState.create({ doc: d, selection: TextSelection.create(d, 4) });
    const tr = state.tr.insertText("\n", 4);
    expect(trimSoftEdges([tr], state.apply(tr))).toBeNull();
  });
  it("judges the guards on the trimmed state, from the old caret mapped through it (review 20, finding 4)", () => {
    let state = EditorState.create({ doc, selection: TextSelection.create(doc, 5) });
    let root = state.tr;
    splitBlock(state, (tr) => {
      root = tr;
    });
    state = state.apply(root);
    const seen: [number, number][] = [];
    const out = withSoftEdges([root], state, 5, (s, head) => {
      seen.push([s.doc.child(1).textContent.length, head]);
      return s.tr.setSelection(TextSelection.create(s.doc, 2));
    });
    // The guard saw the trimmed block ("two.") and the old caret, 5, mapped.
    expect(seen).toEqual([[4, 5]]);
    expect(out?.docChanged).toBe(true);
    expect(out?.selection.head).toBe(2);
    // With nothing to trim, the guard alone.
    const plain = EditorState.create({ doc: schema.node("doc", null, [p("x")]) });
    const g = plain.tr;
    expect(withSoftEdges([], plain, 1, () => g)).toBe(g);
  });
});
