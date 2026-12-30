// @vitest-environment happy-dom

import { type AnyExtension, Editor, Extension } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { Plugin } from "@tiptap/pm/state";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import {
  AnnotationAutoDismiss,
  SKIP_AUTO_DISMISS_META,
} from "../../src/client/editor/extensions/annotation-auto-dismiss";
import {
  flatOffsetToPmPos,
  pmDocFlatText,
  pmPosToFlatOffset,
  relRangeToPmPositions,
} from "../../src/client/positions";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants";
import { anchorFlatRange } from "../../src/shared/positions/ydoc";
import type { Annotation } from "../../src/shared/types";
import { off } from "../helpers/positions";

/**
 * Auto-dismiss on deleted text, against a REAL y-prosemirror binding: the whole
 * point of the design is that ProseMirror steps and the Yjs diff disagree in
 * places (a split collapses live anchors), so a mocked binding would prove
 * nothing.
 */

const live: Editor[] = [];
afterEach(() => {
  for (const e of live.splice(0)) e.destroy();
});

function boundEditor(markdown: string, extra: AnyExtension[] = []) {
  const ydoc = new Y.Doc();
  loadMarkdown(ydoc, markdown);
  const editor = new Editor({
    extensions: [
      ...buildSchemaExtensions(),
      ...extra,
      Collaboration.configure({ document: ydoc }),
      AnnotationAutoDismiss.configure({ ydoc }),
    ],
  });
  live.push(editor);
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const get = (id: string) => map.get(id) as Annotation;
  return { ydoc, editor, map, get };
}

/** Seed a pending record over the first occurrence of `text`, anchored like a real one. */
function seed(
  env: ReturnType<typeof boundEditor>,
  id: string,
  text: string,
  extra: Partial<Annotation> = {},
): void {
  const flat = pmDocFlatText(env.editor.state.doc);
  const from = flat.indexOf(text);
  if (from < 0) throw new Error(`no "${text}" in ${JSON.stringify(flat)}`);
  const range = { from: off(from), to: off(from + text.length) };
  const relRange = anchorFlatRange(env.ydoc, range.from, range.to);
  if (!relRange) throw new Error("anchor did not mint");
  env.map.set(id, {
    id,
    author: "user",
    type: "highlight",
    audience: "private",
    range,
    relRange,
    content: "",
    status: "pending",
    timestamp: 1,
    textSnapshot: text,
    ...extra,
  } as Annotation);
}

/** PM range of the first occurrence of `text` in the current document. */
function pmRangeOf(editor: Editor, text: string): { from: number; to: number } {
  const flat = pmDocFlatText(editor.state.doc);
  const from = flat.indexOf(text);
  if (from < 0) throw new Error(`no "${text}"`);
  return {
    from: flatOffsetToPmPos(editor.state.doc, off(from)),
    to: flatOffsetToPmPos(editor.state.doc, off(from + text.length)),
  };
}

/**
 * A plugin registered BEFORE auto-dismiss that appends a doc-changing
 * transaction in the first round, as Tiptap's paste rules do: bold the first
 * character once per user edit.
 */
const appendCalls: string[] = [];
const appendMarkOnChange = Extension.create({
  name: "testAppendMark",
  // Ahead of auto-dismiss, like Tiptap's core PasteRules plugin.
  priority: 1000,
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(trs, _old, state) {
          if (!trs.some((tr) => tr.docChanged && !tr.getMeta("appendedTransaction"))) return null;
          const bold = state.schema.marks.bold;
          appendCalls.push(Object.keys(state.schema.marks).join(","));
          return bold ? state.tr.addMark(1, 2, bold.create()) : null;
        },
      }),
    ];
  },
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function undoManager(editor: Editor): Y.UndoManager {
  const state = yUndoPluginKey.getState(editor.state) as
    | { undoManager?: Y.UndoManager }
    | undefined;
  if (!state?.undoManager) throw new Error("no UndoManager");
  return state.undoManager;
}

describe("auto-dismiss on deleted text", () => {
  it("dismisses a record whose whole text the user deletes, with the reason", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
    expect(env.get("a1").dismissReason).toBe("text-deleted");
    expect(env.get("a1").resolvedBy).toBeUndefined();
  });

  it("covers every type and author: a user note and a Claude comment", async () => {
    const env = boundEditor("One two three four.\n");
    seed(env, "note", "two", { type: "note", content: "mine" });
    seed(env, "claude", "four", {
      type: "comment",
      author: "claude",
      audience: "outbound",
      content: "hm",
    });
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "two"));
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "four"));
    await settle();
    expect(env.get("note").dismissReason).toBe("text-deleted");
    expect(env.get("claude").dismissReason).toBe("text-deleted");
  });

  it("leaves a partial deletion alone", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta gamma");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta "));
    await settle();
    expect(env.get("a1").status).toBe("pending");
  });

  it("does not dismiss on Enter inside the text (a split collapses the Yjs anchors)", async () => {
    const env = boundEditor("abcdef\n");
    seed(env, "a1", "def");
    const { from } = pmRangeOf(env.editor, "def");
    env.editor.chain().setTextSelection(from).splitBlock().run();
    await settle();
    expect(env.get("a1").status).toBe("pending");
    // The split did collapse the live anchors, which is why anchors alone cannot decide.
    expect(pmDocFlatText(env.editor.state.doc)).toContain("def");
  });

  it("keeps a record whose text was replaced by the identical text (exact retype counts)", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    const r = pmRangeOf(env.editor, "beta");
    env.editor.commands.insertContentAt(r, "beta");
    await settle();
    const rec = env.get("a1");
    expect(rec.status).toBe("pending");
    const resolved =
      rec.relRange && relRangeToPmPositions(env.ydoc, env.editor.state.doc, rec.relRange);
    expect(resolved && env.editor.state.doc.textBetween(resolved.from, resolved.to)).toBe("beta");
  });

  it("dismisses when the user types different text over exactly the annotated text", async () => {
    // A step's map ignores assoc at its own boundaries, so the two ends map
    // apart around the new text; coverage, not the ends, has to decide.
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    env.editor.commands.insertContentAt(pmRangeOf(env.editor, "beta"), "X");
    await settle();
    expect(env.get("a1").dismissReason).toBe("text-deleted");
  });

  it("keeps a record whose text one edit moved elsewhere (a drag)", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    const r = pmRangeOf(env.editor, "beta");
    const end = pmRangeOf(env.editor, ".").from;
    env.editor.chain().insertContentAt(end, " beta").deleteRange(r).run();
    await settle();
    const rec = env.get("a1");
    expect(rec.status).toBe("pending");
    const resolved =
      rec.relRange && relRangeToPmPositions(env.ydoc, env.editor.state.doc, rec.relRange);
    expect(resolved && env.editor.state.doc.textBetween(resolved.from, resolved.to)).toBe("beta");
  });

  it("ignores a deletion that arrives from elsewhere, and a later keystroke beside it", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    // A remote/Claude/reload deletion: straight into the Y.Doc, not through ProseMirror.
    const para = env.ydoc.getXmlFragment("default").get(0) as Y.XmlElement;
    const text = para.get(0) as Y.XmlText;
    env.ydoc.transact(() => text.delete("Alpha ".length, "beta".length), "remote");
    await settle();
    expect(env.get("a1").status).toBe("pending");
    // The user now types next to where it was: still not theirs to dismiss.
    const at = pmRangeOf(env.editor, " gamma").from;
    env.editor
      .chain()
      .setTextSelection(at)
      .deleteRange({ from: at, to: at + 1 })
      .run();
    await settle();
    expect(env.get("a1").status).toBe("pending");
  });

  it("Ctrl+Z restores it to pending, re-anchored so a fresh replica resolves it", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
    undoManager(env.editor).stopCapturing();
    undoManager(env.editor).undo();
    await settle();
    const rec = env.get("a1");
    expect(rec.status).toBe("pending");
    expect(rec.dismissReason).toBeUndefined();
    // A replica that never saw the undo's local `redone` pointers.
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(env.ydoc));
    const other = new Editor({
      extensions: [...buildSchemaExtensions(), Collaboration.configure({ document: replica })],
    });
    live.push(other);
    const resolved = rec.relRange && relRangeToPmPositions(replica, other.state.doc, rec.relRange);
    expect(resolved && other.state.doc.textBetween(resolved.from, resolved.to)).toBe("beta");
  });

  it("a redo deletes the text again and dismisses again; a further undo restores", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    const um = undoManager(env.editor);
    um.stopCapturing();
    um.undo();
    await settle();
    expect(env.get("a1").status).toBe("pending");
    um.redo();
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
    expect(env.get("a1").dismissReason).toBe("text-deleted");
    um.undo();
    await settle();
    expect(env.get("a1").status).toBe("pending");
  });

  it("dismisses when Ctrl+Z removes typed text an annotation was then put on", async () => {
    const env = boundEditor("Alpha gamma.\n");
    const at = pmRangeOf(env.editor, "gamma").from;
    env.editor.commands.insertContentAt(at, "beta ");
    await settle();
    const um = undoManager(env.editor);
    um.stopCapturing();
    seed(env, "a1", "beta");
    um.undo();
    await settle();
    expect(pmDocFlatText(env.editor.state.doc)).not.toContain("beta");
    expect(env.get("a1").dismissReason).toBe("text-deleted");
  });

  it("restores it when the user types the same text back where it was", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    const { from } = pmRangeOf(env.editor, "beta");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
    for (const [i, ch] of [..."beta"].entries()) {
      env.editor.commands.insertContentAt(from + i, ch);
      await settle();
    }
    expect(env.get("a1").status).toBe("pending");
    expect(env.get("a1").range).toEqual({ from: 6, to: 10 });
  });

  it("does not touch a record that is already dismissed or unanchored", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "done", "beta", { status: "dismissed" });
    seed(env, "loose", "gamma");
    const { relRange: _r, ...loose } = env.get("loose");
    env.map.set("loose", loose);
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta gamma"));
    await settle();
    expect(env.get("done").dismissReason).toBeUndefined();
    expect(env.get("loose").status).toBe("pending");
  });
  it("keeps a record on its own copy when the replacement repeats its text", async () => {
    const env = boundEditor("the cat and the dog\n");
    const flat = pmDocFlatText(env.editor.state.doc);
    const second = flat.indexOf("the", 1);
    const range = { from: off(second), to: off(second + 3) };
    const relRange = anchorFlatRange(env.ydoc, range.from, range.to);
    env.map.set("a1", {
      id: "a1",
      author: "user",
      type: "highlight",
      audience: "private",
      range,
      relRange,
      content: "",
      status: "pending",
      timestamp: 1,
      textSnapshot: "the",
    } as Annotation);
    env.editor.commands.insertContentAt(
      pmRangeOf(env.editor, "the cat and the dog"),
      "the cat and the dog!",
    );
    await settle();
    const rec = env.get("a1");
    expect(rec.status).toBe("pending");
    const resolved =
      rec.relRange && relRangeToPmPositions(env.ydoc, env.editor.state.doc, rec.relRange);
    // Still on the SECOND "the", not moved onto the first.
    const doc = env.editor.state.doc;
    expect(resolved && pmPosToFlatOffset(doc, resolved.from)).toBe(
      pmDocFlatText(doc).indexOf("the", 1),
    );
  });

  it("leaves records alone when an accept (or its undo) rewrites their span", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    env.editor
      .chain()
      .setMeta(SKIP_AUTO_DISMISS_META, true)
      .insertContentAt(pmRangeOf(env.editor, "beta"), "delta")
      .run();
    await settle();
    expect(env.get("a1").status).toBe("pending");
  });

  it("still judges the user's edit when another plugin appends a transaction (a paste rule)", async () => {
    const env = boundEditor("Alpha beta gamma.\n", [appendMarkOnChange]);
    seed(env, "a1", "beta");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    expect(appendCalls, "the test plugin never appended").not.toEqual([]);
    expect(env.get("a1").dismissReason).toBe("text-deleted");
  });
  it("Ctrl+Z after a move follows the text back instead of dismissing", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta", { textSnapshot: "beta" });
    const r = pmRangeOf(env.editor, "beta");
    const end = pmRangeOf(env.editor, ".").from;
    env.editor.chain().insertContentAt(end, " beta").deleteRange(r).run();
    await settle();
    const um = undoManager(env.editor);
    um.stopCapturing();
    um.undo();

    await settle();
    const rec = env.get("a1");
    expect(rec.status).toBe("pending");
    const doc = env.editor.state.doc;
    const resolved = rec.relRange && relRangeToPmPositions(env.ydoc, doc, rec.relRange);
    expect(resolved && pmPosToFlatOffset(doc, resolved.from)).toBe(6);
    expect(resolved && doc.textBetween(resolved.from, resolved.to)).toBe("beta");
  });

  it("undoing back past a retype and the deletion restores the record", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    const { from } = pmRangeOf(env.editor, "beta");
    const um = undoManager(env.editor);
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    um.stopCapturing();
    for (const [i, ch] of [..."beta"].entries()) {
      env.editor.commands.insertContentAt(from + i, ch);
      await settle();
    }
    expect(env.get("a1").status).toBe("pending");
    um.stopCapturing();
    um.undo(); // takes the retyped text away
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
    um.undo(); // brings the original text back
    await settle();
    expect(pmDocFlatText(env.editor.state.doc)).toContain("Alpha beta gamma");
    expect(env.get("a1").status).toBe("pending");
  });

  it("parks a whole-block deletion's record at a point and strips its dead anchor", async () => {
    const env = boundEditor("First para.\n\nSecond para.\n");
    seed(env, "a1", "First para.");
    const doc = env.editor.state.doc;
    env.editor.commands.deleteRange({ from: 0, to: doc.child(0).nodeSize });
    await settle();
    const rec = env.get("a1");
    expect(rec.dismissReason).toBe("text-deleted");
    expect(rec.range.from).toBe(rec.range.to);
    if (rec.relRange) {
      // Kept only while it still resolves.
      expect(relRangeToPmPositions(env.ydoc, env.editor.state.doc, rec.relRange)).not.toBeNull();
    }
  });

  it("dismisses a two-block record once its text is deleted block by block", async () => {
    const env = boundEditor("abc\n\ndef\n");
    const flat = pmDocFlatText(env.editor.state.doc);
    const range = { from: off(flat.indexOf("abc")), to: off(flat.indexOf("def") + 3) };
    const relRange = anchorFlatRange(env.ydoc, range.from, range.to);
    env.map.set("a1", {
      id: "a1",
      author: "user",
      type: "highlight",
      audience: "private",
      range,
      relRange,
      content: "",
      status: "pending",
      timestamp: 1,
    } as Annotation);
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "abc"));
    await settle();
    expect(env.get("a1").status).toBe("pending");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "def"));
    await settle();
    expect(env.get("a1").dismissReason).toBe("text-deleted");
  });
  it("dismisses when the typed text shares the first character (the diff keeps it)", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    env.editor.commands.insertContentAt(pmRangeOf(env.editor, "beta"), "b");
    await settle();
    const rec = env.get("a1");
    expect(rec.dismissReason).toBe("text-deleted");
    expect(rec.range.from).toBe(rec.range.to);
  });

  it("Ctrl+Z of an Enter does not dismiss a record put on the text after it", async () => {
    const env = boundEditor("abcdef\n");
    const { from } = pmRangeOf(env.editor, "def");
    const um = undoManager(env.editor);
    env.editor.chain().setTextSelection(from).splitBlock().run();
    await settle();
    um.stopCapturing();
    seed(env, "a1", "def");
    um.undo();
    await settle();
    expect(pmDocFlatText(env.editor.state.doc)).toContain("abcdef");
    const rec = env.get("a1");
    expect(rec.status).toBe("pending");
    const resolved =
      rec.relRange && relRangeToPmPositions(env.ydoc, env.editor.state.doc, rec.relRange);
    expect(resolved && env.editor.state.doc.textBetween(resolved.from, resolved.to)).toBe("def");
  });

  /** Backspace `text` away one character at a time, from its end. */
  async function backspaceAway(env: ReturnType<typeof boundEditor>, text: string) {
    const { from, to } = pmRangeOf(env.editor, text);
    for (let end = to; end > from; end--) {
      env.editor.commands.deleteRange({ from: end - 1, to: end });
      await settle();
    }
  }

  function anchoredText(env: ReturnType<typeof boundEditor>, id: string): string | null {
    const rec = env.get(id);
    const resolved =
      rec.relRange && relRangeToPmPositions(env.ydoc, env.editor.state.doc, rec.relRange);
    return resolved ? env.editor.state.doc.textBetween(resolved.from, resolved.to) : null;
  }

  it("Ctrl+Z restores the whole text after a keystroke-by-keystroke deletion", async () => {
    const env = boundEditor("The quick fox jumps.\n");
    seed(env, "a1", "fox");
    await backspaceAway(env, "fox");
    expect(env.get("a1").dismissReason).toBe("text-deleted");
    const um = undoManager(env.editor);
    um.undo();
    await settle();
    expect(pmDocFlatText(env.editor.state.doc)).toContain("quick fox jumps");
    expect(env.get("a1").status).toBe("pending");
    expect(anchoredText(env, "a1")).toBe("fox");
  });

  it("retyping the whole word after a keystroke-by-keystroke deletion restores it on the word", async () => {
    const env = boundEditor("The quick fox jumps.\n");
    seed(env, "a1", "fox");
    const { from } = pmRangeOf(env.editor, "fox");
    await backspaceAway(env, "fox");
    expect(env.get("a1").status).toBe("dismissed");
    env.editor.commands.insertContentAt(from, "f");
    await settle();
    // One character of three is not the text back.
    expect(env.get("a1").status).toBe("dismissed");
    env.editor.commands.insertContentAt(from + 1, "o");
    await settle();
    env.editor.commands.insertContentAt(from + 2, "x");
    await settle();
    expect(env.get("a1").status).toBe("pending");
    expect(anchoredText(env, "a1")).toBe("fox");
  });

  it("an undo that takes the text away does not re-anchor onto an older copy of it", async () => {
    const env = boundEditor("The cat sat.\n");
    const um = undoManager(env.editor);
    um.stopCapturing();
    const end = pmRangeOf(env.editor, "sat.").to;
    env.editor.commands.insertContentAt(end, " The cat ran.");
    await settle();
    um.stopCapturing();
    // Claude's comment on the second "cat", with a whole snapshot.
    const flat = pmDocFlatText(env.editor.state.doc);
    const second = flat.indexOf("cat", flat.indexOf("cat") + 1);
    const range = { from: off(second), to: off(second + 3) };
    const relRange = anchorFlatRange(env.ydoc, range.from, range.to);
    env.map.set("c1", {
      id: "c1",
      author: "claude",
      type: "comment",
      audience: "outbound",
      range,
      relRange,
      content: "Which cat?",
      status: "pending",
      timestamp: 1,
      textSnapshot: "cat",
    } as Annotation);
    um.undo();
    await settle();
    expect(pmDocFlatText(env.editor.state.doc)).not.toContain("ran");
    expect(env.get("c1").status).toBe("dismissed");
    expect(env.get("c1").dismissReason).toBe("text-deleted");
  });

  it("Ctrl+Z of an Enter finds the text by its live anchor when the stored range is stale", async () => {
    const env = boundEditor("abcdef\n");
    const um = undoManager(env.editor);
    const { from } = pmRangeOf(env.editor, "def");
    env.editor.chain().setTextSelection(from).splitBlock().run();
    await settle();
    um.stopCapturing();
    seed(env, "a1", "def");
    // Browser edits never refresh the stored flat range: make it far off.
    env.map.set("a1", { ...env.get("a1"), range: { from: off(400), to: off(403) } });
    um.undo();
    await settle();
    expect(env.get("a1").status).toBe("pending");
    expect(anchoredText(env, "a1")).toBe("def");
  });

  it("an undo over a record with an empty snapshot finishes (no endless search)", async () => {
    const env = boundEditor("Alpha gamma.\n");
    const at = pmRangeOf(env.editor, "gamma").from;
    env.editor.commands.insertContentAt(at, "beta ");
    await settle();
    const um = undoManager(env.editor);
    um.stopCapturing();
    seed(env, "a1", "beta", { textSnapshot: "" });
    um.undo();
    await settle();
    expect(pmDocFlatText(env.editor.state.doc)).not.toContain("beta");
  });

  it("dismisses on Ctrl+Z a browser-made record that carries no snapshot", async () => {
    const env = boundEditor("Alpha gamma.\n");
    const at = pmRangeOf(env.editor, "gamma").from;
    env.editor.commands.insertContentAt(at, "beta ");
    await settle();
    const um = undoManager(env.editor);
    um.stopCapturing();
    seed(env, "a1", "beta", { textSnapshot: undefined });
    um.undo();
    await settle();
    expect(env.get("a1").dismissReason).toBe("text-deleted");
    um.redo();
    await settle();
    expect(env.get("a1").status).toBe("pending");
  });

  it("a cut and a paste elsewhere brings the record back on the pasted text", async () => {
    const env = boundEditor("Alpha beta gamma.\n\nSecond line here.\n");
    seed(env, "a1", "beta");
    const cut = pmRangeOf(env.editor, "beta");
    env.editor.view.dispatch(
      env.editor.state.tr.delete(cut.from, cut.to).setMeta("uiEvent", "cut"),
    );
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
    const at = pmRangeOf(env.editor, "here").from;
    env.editor.view.dispatch(
      env.editor.state.tr.insertText("beta ", at).setMeta("uiEvent", "paste"),
    );
    await settle();
    expect(env.get("a1").status).toBe("pending");
    expect(anchoredText(env, "a1")).toBe("beta");
  });

  it("Ctrl+Z after deleting everything brings back every record it dismissed", async () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i + 100}`);
    const env = boundEditor(words.map((w) => `Before ${w} after.\n`).join("\n"));
    for (const w of words) seed(env, w, w);
    const um = undoManager(env.editor);
    const back = () => words.filter((w) => anchoredText(env, w) === w).length;
    const dismissed = () => words.filter((w) => env.get(w).status === "dismissed").length;
    um.stopCapturing();
    // Two steps, as the keys are: y-sync ignores a first change that empties the document.
    env.editor.commands.selectAll();
    env.editor.commands.deleteSelection();
    await settle();
    expect(dismissed()).toBe(words.length);
    // One update brings them all back, and one takes them away again.
    let updates = 0;
    env.ydoc.on("update", () => {
      updates += 1;
    });
    // Nor does it walk the document for each: on 5 MB, 1,000 records froze the editor.
    let walks = 0;
    const body = env.ydoc.getXmlFragment("default");
    const toArray = body.toArray.bind(body);
    body.toArray = () => {
      walks += 1;
      return toArray();
    };
    for (const [act, count] of [
      ["undo", back],
      ["redo", dismissed],
      ["undo", back],
    ] as const) {
      updates = 0;
      walks = 0;
      um[act]();
      await settle();
      expect(updates).toBeLessThanOrEqual(3);
      expect(walks).toBeLessThan(10);
      expect([act, count()]).toEqual([act, words.length]);
    }
    expect(dismissed()).toBe(0);
  });

  it("a word pasted back does not reopen every record that was on such a word", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `t${i}`);
    const env = boundEditor(`${ids.map(() => "TODO here.\n").join("\n")}\nLast line.\n`);
    const flat = pmDocFlatText(env.editor.state.doc);
    let from = -1;
    for (const id of ids) {
      from = flat.indexOf("TODO", from + 1);
      const range = { from: off(from), to: off(from + 4) };
      const relRange = anchorFlatRange(env.ydoc, range.from, range.to) ?? undefined;
      seed(env, id, "TODO", { range, relRange });
    }
    const to = pmRangeOf(env.editor, "Last").from - 1;
    env.editor.view.dispatch(env.editor.state.tr.delete(1, to - 1).setMeta("uiEvent", "cut"));
    await settle();
    expect(ids.filter((id) => env.get(id).status === "dismissed")).toHaveLength(30);
    const at = pmRangeOf(env.editor, "line").from;
    env.editor.view.dispatch(
      env.editor.state.tr.insertText("TODO ", at).setMeta("uiEvent", "paste"),
    );
    await settle();
    expect(ids.filter((id) => env.get(id).status === "pending").length).toBeLessThanOrEqual(16);
  });

  it("a paste of the same text after a plain delete does not bring the record back", async () => {
    const env = boundEditor("Alpha beta gamma.\n\nSecond line here.\n");
    seed(env, "a1", "beta");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    const at = pmRangeOf(env.editor, "here").from;
    env.editor.view.dispatch(
      env.editor.state.tr.insertText("beta ", at).setMeta("uiEvent", "paste"),
    );
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
  });

  it("never reopens a record Claude dismissed, by retype or Ctrl+Z", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    const { from } = pmRangeOf(env.editor, "beta");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    const um = undoManager(env.editor);
    um.stopCapturing();
    um.undo();
    await settle();
    expect(env.get("a1").status).toBe("pending");
    // Claude's tandem_edit removes the text and dismisses the record itself.
    um.stopCapturing();
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    env.map.set("a1", {
      ...env.get("a1"),
      status: "dismissed",
      dismissReason: "text-deleted",
      resolvedBy: "claude",
    });
    for (const [i, ch] of [..."beta"].entries()) {
      env.editor.commands.insertContentAt(from + i, ch);
      await settle();
    }
    expect(env.get("a1").status).toBe("dismissed");
    expect(env.get("a1").resolvedBy).toBe("claude");
  });

  it("forgets a Backspace run once the text is typed into", async () => {
    const env = boundEditor("The quick fox jumps.\n");
    seed(env, "a1", "fox", { textSnapshot: undefined });
    const r = pmRangeOf(env.editor, "fox");
    env.editor.commands.deleteRange({ from: r.to - 1, to: r.to }); // "fo"
    await settle();
    env.editor.commands.insertContentAt(r.from + 1, "y"); // "fyo"
    await settle();
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "fyo"));
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
    for (const [i, ch] of [..."fox"].entries()) {
      env.editor.commands.insertContentAt(r.from + i, ch);
      await settle();
    }
    expect(env.get("a1").status).toBe("dismissed");
  });

  it("dismisses when the replacement holds the text only inside a longer word", async () => {
    const env = boundEditor("The art of war.\n");
    seed(env, "a1", "art");
    const r = pmRangeOf(env.editor, "art");
    env.editor.view.dispatch(env.editor.state.tr.insertText("parts", r.from, r.to));
    await settle();
    expect(env.get("a1").dismissReason).toBe("text-deleted");
  });

  it("a later paste that merely contains the text does not bring the record back", async () => {
    const env = boundEditor("Alpha beta gamma.\n\nSecond line here.\n");
    seed(env, "a1", "beta");
    env.editor.commands.deleteRange(pmRangeOf(env.editor, "beta"));
    await settle();
    env.editor.commands.insertContentAt(pmRangeOf(env.editor, "here").from, "alphabetagamma ");
    await settle();
    env.editor.commands.insertContentAt(pmRangeOf(env.editor, "here").from, "the beta test ");
    await settle();
    expect(env.get("a1").status).toBe("dismissed");
  });

  it("dismisses a record in a deleted copy among repeated identical paragraphs", async () => {
    const env = boundEditor("Start.\n\nSame.\n\nSame.\n\nSame.\n\nSame.\n\nSame.\n\nEnd.\n");
    seed(env, "a1", "Same");
    const doc = env.editor.state.doc;
    // Delete the first three "Same." paragraphs in one edit.
    const from = doc.child(0).nodeSize;
    const to = from + doc.child(1).nodeSize * 3;
    env.editor.view.dispatch(env.editor.state.tr.delete(from, to));
    await settle();
    expect(env.get("a1").dismissReason).toBe("text-deleted");
  });

  it("keeps a moved record when a second dispatch lands in the same tick", async () => {
    const env = boundEditor("Alpha beta gamma.\n");
    seed(env, "a1", "beta");
    const r = pmRangeOf(env.editor, "beta");
    // The replacement repeats the word between new words, so the Yjs diff
    // cannot keep the old items: only the planned keep anchors it.
    env.editor.view.dispatch(env.editor.state.tr.insertText("x beta y", r.from - 1, r.to + 1));
    env.editor.view.dispatch(env.editor.state.tr.insertText("Big ", 1));
    await settle();
    expect(env.get("a1").status).toBe("pending");
    expect(anchoredText(env, "a1")).toBe("beta");
  });
});
