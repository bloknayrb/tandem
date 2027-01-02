// @vitest-environment happy-dom
/**
 * Keeping and putting back the AI's direct edits, in the real editor bound to
 * the document the registered edit tools write to.
 */

import type { Client } from "@modelcontextprotocol/client";
import { Editor, type Extensions } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  createDirectEditsReview,
  type DirectEditsReview,
} from "../../src/client/editor/direct-edits/review";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { AnnotationAutoDismiss } from "../../src/client/editor/extensions/annotation-auto-dismiss";
import { AnnotationPingExtension } from "../../src/client/editor/extensions/annotationPing";
import { AuthorshipExtension } from "../../src/client/editor/extensions/authorship";
import { AwarenessExtension } from "../../src/client/editor/extensions/awareness";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";
import {
  DirectEditMarksExtension,
  directEditMarksKey,
} from "../../src/client/editor/extensions/direct-edit-marks";
import { FrontmatterGuardExtension } from "../../src/client/editor/extensions/frontmatter-guard";
import { undoHistoryOf } from "../../src/client/editor/text-undo-manager";
import { relRangeToPmPositions } from "../../src/client/positions";
import { loadMarkdown, saveMarkdown } from "../../src/server/file-io/markdown.js";
import { extractText, registerDocumentTools } from "../../src/server/mcp/document.js";
import {
  AUTHORSHIP_TOGGLE_KEY,
  Y_MAP_ANNOTATIONS,
  Y_MAP_AUTHORSHIP,
  Y_MAP_AWARENESS,
} from "../../src/shared/constants";
import { directEditsOf } from "../../src/shared/direct-edits/record.js";
import { withBrowser, withInternal } from "../../src/shared/origins";
import { toFlatOffset } from "../../src/shared/positions/types";
import { anchorFlatRange } from "../../src/shared/positions/ydoc";
import type { AuthorshipRange } from "../../src/shared/types";
import { bodySignature, setReviewDirectEdits } from "../helpers/direct-edits.js";
import { clearOpenDocs, setupMarkdownDoc } from "../helpers/doc-service.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";
import { mulberry32 } from "../helpers/prng.js";

let client: Client;
let close: (() => Promise<void>) | undefined;
let n = 0;
const cleanups: (() => void)[] = [];

beforeEach(async () => {
  clearOpenDocs();
  setReviewDirectEdits(true);
  ({ client, close } = await setupMcpServer([registerDocumentTools], {
    dispatch: ownershipTestDispatch,
  }));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  setReviewDirectEdits(false);
  await close?.();
  close = undefined;
});

interface Rig {
  doc: Y.Doc;
  editor: Editor;
  review: DirectEditsReview;
}

function open(md: string): Rig {
  return show(setupMarkdownDoc(`direct-edits-review-${n++}`, md));
}

/** An editor on `doc`, with its review. */
function show(doc: Y.Doc): Rig {
  const editor = new Editor({
    extensions: [
      ...buildSchemaExtensions(),
      editorCollaboration(doc),
      AuthorshipExtension.configure({ ydoc: doc }),
      AnnotationAutoDismiss.configure({ ydoc: doc }),
      DirectEditMarksExtension,
      FrontmatterGuardExtension,
    ],
  });
  const review = createDirectEditsReview(editor, { onChange: () => {} });
  if (!review) throw new Error("The editor is not bound to a document");
  cleanups.push(() => {
    review.destroy();
    editor.destroy();
  });
  return { doc, editor, review };
}

async function call(name: string, args: Record<string, unknown>) {
  const parsed = parseResult(await client.callTool({ name, arguments: args }));
  expect(parsed.error, JSON.stringify(parsed)).toBe(false);
}

async function edit({ doc }: Rig, target: string, newText: string) {
  const from = extractText(doc).indexOf(target);
  expect(from, target).toBeGreaterThanOrEqual(0);
  await call("tandem_edit", { from, to: from + target.length, newText });
}

/** Another window deletes block `index`. */
function deleteBlockElsewhere({ doc }: Rig, index: number) {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  withBrowser(other, () => other.getXmlFragment("default").delete(index, 1));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
}

const editList = ({ doc }: Rig, item: string, rest: Record<string, unknown>) =>
  call("tandem_editList", { at: extractText(doc).indexOf(item), ...rest });

/** Look the edits up now, without waiting out the typing pause. */
function settle({ review }: Rig) {
  review.step(0);
}
/** An editor shows an empty document as one empty paragraph, and writes it so. */
const shape = (doc: Y.Doc) => bodySignature(doc) || "paragraph()[]";
const ids = (rig: Rig) => directEditsOf(rig.doc).map((r) => r.id);
const undoManager = (editor: Editor) =>
  (yUndoPluginKey.getState(editor.state) as { undoManager: Y.UndoManager }).undoManager;

/** The words each author's colour covers now, joined per entry. */
function coloured({ doc, editor }: Rig, author: "user" | "claude"): string[] {
  const out: string[] = [];
  doc.getMap(Y_MAP_AUTHORSHIP).forEach((value) => {
    const entry = value as AuthorshipRange;
    if (entry.author !== author || !entry.relRange) return;
    const at = relRangeToPmPositions(doc, editor.state.doc, entry.relRange);
    if (at && at.from < at.to) out.push(editor.state.doc.textBetween(at.from, at.to, "\n"));
  });
  return out.sort();
}

/** Put the caret after `text` and type, as the user. */
function type({ editor }: Rig, after: string, words: string) {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    const i = node.isText ? (node.text ?? "").indexOf(after) : -1;
    if (at === -1 && i !== -1) at = pos + i + after.length;
  });
  expect(at, after).toBeGreaterThan(-1);
  editor.view.dispatch(editor.state.tr.insertText(words, at));
}

/** Delete a word, or with `node` the whole row, item or paragraph that reads like it. */
function remove({ editor }: Rig, text: string, node?: string, last = false) {
  const found: [number, number][] = [];
  editor.state.doc.descendants((child, pos) => {
    if (node) {
      if (child.type.name === node && child.textContent === text) {
        found.push([pos, pos + child.nodeSize]);
      }
      return;
    }
    const i = child.isText ? (child.text ?? "").indexOf(text) : -1;
    if (i !== -1) found.push([pos + i, pos + i + text.length]);
  });
  const range = last ? found.at(-1) : found[0];
  expect(range, text).toBeDefined();
  editor.view.dispatch(editor.state.tr.delete(...range!));
}

const CASES: [string, string, (rig: Rig) => Promise<void>][] = [
  ["a replacement", "one two three", (r) => edit(r, "two", "2")],
  ["a deletion", "one two three", (r) => edit(r, "two ", "")],
  ["formatted text", "one **two** [three](https://example.com) four", (r) => edit(r, "two th", "")],
  ["a whole paragraph's text", "one\n\ntwo\n\nthree", (r) => edit(r, "two", "")],
  ["an edit across paragraphs", "one\n\ntwo\n\nthree", (r) => edit(r, "ne\ntwo\nth", "x")],
  [
    "several edits",
    "one two three\n\n- four\n- five\n\nsix",
    async (r) => {
      await edit(r, "one", "1");
      await edit(r, "three", "3");
      await edit(r, "five", "");
      await editList(r, "four", { op: "insertAfter", markdown: "- new" });
      await edit(r, "six", "seven");
    },
  ],
  [
    "ticking a box",
    "- [ ] one\n- [ ] two",
    (r) => editList(r, "two", { op: "setChecked", checked: true }),
  ],
  ["removing an item", "- one\n- two\n- three", (r) => editList(r, "two", { op: "remove" })],
  [
    "removing a list's only item",
    "one\n\n- two\n\nthree",
    (r) => editList(r, "two", { op: "remove" }),
  ],
  ["removing the only nested item", "- one\n  - two", (r) => editList(r, "two", { op: "remove" })],
  [
    "adding items",
    "- one\n- two",
    (r) => editList(r, "one", { op: "insertAfter", markdown: "- a\n- b" }),
  ],
  ["appending", "one", () => call("tandem_appendContent", { content: "## Two\n\n- three" })],
  [
    "appending to an empty document",
    "",
    () => call("tandem_appendContent", { content: "one\n\ntwo" }),
  ],
  ["a table cell", "| a | b |\n| - | - |\n| c | d |", (r) => edit(r, "c", "see")],
];

describe("a reload from disk while the editor is open", () => {
  /** The editor's own document, joined to the server's as over the network. */
  function openSynced(md: string, extensions: (doc: Y.Doc) => Extensions) {
    const server = setupMarkdownDoc(`direct-edits-sync-${n++}`, md);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
    server.on("update", (update: Uint8Array) => Y.applyUpdate(doc, update));
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin) Y.applyUpdate(server, update);
    });
    const editor = new Editor({
      extensions: [...buildSchemaExtensions(), editorCollaboration(doc), ...extensions(doc)],
    });
    cleanups.push(() => editor.destroy());
    return { server, editor };
  }

  it.each([
    ["authorship", Y_MAP_AUTHORSHIP, (ydoc: Y.Doc) => AuthorshipExtension.configure({ ydoc })],
    ["awareness", Y_MAP_AWARENESS, (ydoc: Y.Doc) => AwarenessExtension.configure({ ydoc })],
    ["pings", Y_MAP_ANNOTATIONS, (ydoc: Y.Doc) => AnnotationPingExtension.configure({ ydoc })],
  ])("is not undone by the %s redraw it causes", async (_name, map, extension) => {
    localStorage.setItem(AUTHORSHIP_TOGGLE_KEY, "true");
    cleanups.push(() => localStorage.removeItem(AUTHORSHIP_TOGGLE_KEY));
    const { server, editor } = openSynced("old words", (doc) => [extension(doc)]);
    // Past the quiet time after which a new annotation pings.
    await new Promise((r) => setTimeout(r, 1_100));
    withInternal(server, () => {
      loadMarkdown(server, "new words");
      server.getMap(map).set("ann_new", {
        id: "ann_new",
        type: "comment",
        author: "claude",
        status: "pending",
        content: "hi",
        range: { from: 0, to: 3 },
        timestamp: 1,
      });
    });
    expect(editor.getText()).toBe("new words");
    expect(extractText(server)).toBe("new words");
  });
});

describe("the user's own words", () => {
  it("are not taken for the AI's copy after that one was deleted", async () => {
    const rig = open("Thanks for reading everyone.\n\nmiddle");
    await call("tandem_appendContent", { content: "Thanks for reading everyone." });
    remove(rig, "Thanks for reading everyone.", "paragraph", true);
    settle(rig);
    expect(rig.review.items[0].range).toBeNull();
    expect(rig.review.putBack(ids(rig))).toBeNull();
    remove(rig, "middle", "paragraph");
    settle(rig);
    expect(rig.review.putBack(ids(rig))).toBeNull();
    expect(extractText(rig.doc)).toBe("Thanks for reading everyone.");
  });

  it("are not rewritten when another item read the same", async () => {
    const rig = open("- status: done\n- status: open");
    await edit(rig, "done", "open");
    settle(rig);
    remove(rig, "status: open", "listItem");
    settle(rig);
    expect(rig.review.putBack(ids(rig))).toBeNull();
    expect(extractText(rig.doc)).toBe("status: open");
  });

  it("are not written into another empty cell", async () => {
    const rig = open("| a | b |\n| - | - |\n| c | d |\n| e |  |");
    await edit(rig, "c", "");
    remove(rig, "d", "tableRow");
    const before = extractText(rig.doc);
    settle(rig);
    expect(rig.review.putBack(ids(rig))).toBeNull();
    expect(extractText(rig.doc)).toBe(before);
  });

  it("are not put in twice when the AI makes the same edit again", async () => {
    const rig = open("one two three");
    await edit(rig, "two", "2");
    remove(rig, "2");
    type(rig, "one ", "two");
    await edit(rig, "two", "2");
    expect(ids(rig)).toHaveLength(1);
    rig.review.putBack(ids(rig));
    expect(extractText(rig.doc)).toBe("one two three");
  });

  it("survive putting back all of two edits that came to overlap", async () => {
    const rig = open("one two three\n\nend");
    await edit(rig, "two", "a long replacement");
    const kept = rig.review.keep(ids(rig));
    await edit(rig, "one a long replacement", "uno a long replacement");
    kept?.undo();
    settle(rig);
    expect(rig.review.items).toHaveLength(2);
    expect(rig.review.putBack(ids(rig))?.count).toBe(1);
    expect(["one a long replacement three\nend", "uno two three\nend"]).toContain(
      extractText(rig.doc),
    );
  });

  it("keep their colour when only a box was ticked", async () => {
    const rig = open("- [ ] buy");
    type(rig, "buy", " milk");
    await editList(rig, "buy", { op: "setChecked", checked: true });
    rig.review.putBack(ids(rig));
    expect(coloured(rig, "user")).toEqual([" milk"]);
    rig.editor.commands.undo();
    expect(coloured(rig, "user")).toEqual([" milk"]);
    expect(coloured(rig, "claude")).toEqual([]);
  });

  it("never turn into the AI's when a put-back is undone", async () => {
    const rig = open("alpha words\n\nbeta\n\ngamma");
    type(rig, "alpha", " mine");
    await edit(rig, "words\nbeta\ngam", "X");
    rig.review.putBack(ids(rig));
    expect(coloured(rig, "claude")).toEqual([]);
    rig.editor.commands.undo();
    expect(coloured(rig, "claude")).toEqual(["X"]);
    rig.editor.commands.redo();
    expect(coloured(rig, "claude")).toEqual([]);
    expect(extractText(rig.doc)).toBe("alpha mine words\nbeta\ngamma");
  });
});

it("keeps the rest of the AI's colour when one passage is put back twice", async () => {
  const rig = open("start");
  await call("tandem_appendContent", { content: "aa bb cc dd ee ff gg" });
  rig.review.keep(ids(rig));
  await edit(rig, "ff", "FF");
  rig.review.putBack(ids(rig));
  await edit(rig, "bb", "BB");
  rig.review.putBack(ids(rig));
  expect(coloured(rig, "claude").join("|")).toContain("gg");
});

it("leaves an edit waiting that took an undone one in, after a redo", async () => {
  const rig = open("one two three");
  await edit(rig, "two", "2");
  rig.review.putBack(ids(rig));
  rig.editor.commands.undo();
  await edit(rig, "2", "3");
  rig.editor.commands.redo();
  expect(ids(rig)).toHaveLength(1);
});

describe("putting back", () => {
  it.each(CASES)("restores %s, and undo and redo go both ways", async (_name, md, run) => {
    const rig = open(md);
    const original = shape(rig.doc);
    await run(rig);
    const edited = bodySignature(rig.doc);
    const count = ids(rig).length;
    expect(count).toBeGreaterThan(0);

    expect(rig.review.putBack(ids(rig))).toMatchObject({ action: "put-back", count });
    expect(shape(rig.doc)).toBe(original);
    expect(ids(rig)).toEqual([]);

    rig.editor.commands.undo();
    expect(bodySignature(rig.doc)).toBe(edited);
    expect(ids(rig)).toHaveLength(count);
    rig.editor.commands.redo();
    expect(shape(rig.doc)).toBe(original);
    expect(ids(rig)).toEqual([]);
    rig.editor.commands.undo();
    expect(ids(rig)).toHaveLength(count);
    settle(rig);
    expect(rig.review.items.every((item) => item.range)).toBe(true);
  });

  it("leaves the other edits waiting", async () => {
    const rig = open("one two three");
    await edit(rig, "one", "1");
    await edit(rig, "three", "3");
    settle(rig);
    const [first, second] = rig.review.items;
    rig.review.putBack([first.record.id]);
    expect(extractText(rig.doc)).toBe("one two 3");
    expect(rig.review.items.map((i) => i.record.id)).toEqual([second.record.id]);
    expect(rig.review.current?.record.id).toBe(second.record.id);
  });

  it("refuses once the user changed the AI's text, and touches nothing", async () => {
    const rig = open("one two three");
    await edit(rig, "two", "twenty-two");
    type(rig, "twenty", " or so");
    const now = extractText(rig.doc);
    expect(rig.review.putBack(ids(rig))).toBeNull();
    expect(extractText(rig.doc)).toBe(now);
    expect(rig.review.items).toMatchObject([{ range: null }]);
    expect(rig.review.items[0].near).not.toBeNull();
  });

  it("keeps what the user wrote around the edit", async () => {
    const rig = open("one two three");
    await edit(rig, "two", "2");
    type(rig, "one", " and a half");
    type(rig, "three", "!");
    rig.review.putBack(ids(rig));
    expect(extractText(rig.doc)).toBe("one and a half two three!");
  });

  it("is its own undo step, apart from the typing before and after it", async () => {
    const rig = open("one two three");
    await edit(rig, "two", "2");
    type(rig, "one", "A");
    rig.review.putBack(ids(rig));
    type(rig, "three", "B");
    expect(extractText(rig.doc)).toBe("oneA two threeB");
    rig.editor.commands.undo();
    expect(extractText(rig.doc)).toBe("oneA two three");
    rig.editor.commands.undo();
    expect(extractText(rig.doc)).toBe("oneA 2 three");
    rig.editor.commands.undo();
    expect(extractText(rig.doc)).toBe("one 2 three");
  });

  it("does nothing in a read-only document", async () => {
    const rig = open("one two");
    await edit(rig, "two", "2");
    rig.editor.setEditable(false);
    expect(rig.review.putBack(ids(rig))).toBeNull();
    expect(extractText(rig.doc)).toBe("one 2");
    expect(rig.review.keep(ids(rig))).toMatchObject({ count: 1 });
  });

  it("does not dismiss a comment on the text it restores", async () => {
    const rig = open("one two three");
    await edit(rig, "two", "2");
    const range = { from: toFlatOffset(4), to: toFlatOffset(5) };
    withBrowser(rig.doc, () =>
      rig.doc.getMap(Y_MAP_ANNOTATIONS).set("a", {
        id: "a",
        type: "comment",
        author: "user",
        content: "why?",
        status: "pending",
        timestamp: 1,
        range,
        relRange: anchorFlatRange(rig.doc, range.from, range.to),
      }),
    );
    rig.review.putBack(ids(rig));
    await Promise.resolve();
    expect(rig.doc.getMap(Y_MAP_ANNOTATIONS).get("a")).toMatchObject({ status: "pending" });
  });
});

it("keeps the edit and its colour when another plugin refuses the put-back", async () => {
  const rig = open("one two three");
  await edit(rig, "two", "2");
  settle(rig);
  const before = coloured(rig, "claude");
  expect(before).toEqual(["2"]);
  let refuse = true;
  rig.editor.registerPlugin(new Plugin({ filterTransaction: (tr) => !(refuse && tr.docChanged) }));
  expect(rig.review.putBack(ids(rig))).toBeNull();
  expect(ids(rig)).toHaveLength(1);
  expect(coloured(rig, "claude")).toEqual(before);
  refuse = false;
  expect(rig.review.putBack(ids(rig))).toMatchObject({ count: 1 });
  expect(extractText(rig.doc)).toBe("one two three");
});

describe("a file's front matter", () => {
  const FRONT = "---\ntitle: a\ntags: b\n---";

  it.each<[string, string, (r: Rig) => Promise<void>]>([
    ["removed whole", `${FRONT}\n\nbody`, (r) => edit(r, FRONT, "")],
    ["removed with the line below", `${FRONT}\n\nbody\n\nend`, (r) => edit(r, `${FRONT}\n`, "")],
    [
      "changed, then removed",
      `${FRONT}\n\nbody`,
      async (r) => {
        await edit(r, "title: a", "title: c");
        await edit(r, FRONT.replace("title: a", "title: c"), "");
      },
    ],
    ["one line changed", `${FRONT}\n\nbody`, (r) => edit(r, "title: a", "title: c")],
    [
      "added to an empty file",
      "",
      () => call("tandem_appendContent", { content: `${FRONT}\n\nx` }),
    ],
    [
      "appended below text",
      "one",
      () => call("tandem_appendContent", { content: `${FRONT}\n\nx` }),
    ],
  ])("comes back as it was: %s", async (_name, md, act) => {
    const rig = open(md);
    const before = shape(rig.doc);
    const saved = saveMarkdown(rig.doc);
    await act(rig);
    expect(shape(rig.doc)).not.toBe(before);
    settle(rig);
    expect(rig.review.putBack(ids(rig))).toMatchObject({ count: 1 });
    expect(shape(rig.doc)).toBe(before);
    expect(saveMarkdown(rig.doc)).toBe(saved);
  });
});

describe("the AI's colour", () => {
  it("leaves with the text, letters both texts share included, and returns on undo", async () => {
    const rig = open("a cat sat");
    await edit(rig, "cat", "cart");
    expect(coloured(rig, "claude")).toEqual(["cart"]);
    rig.review.putBack(ids(rig));
    expect(extractText(rig.doc)).toBe("a cat sat");
    expect(coloured(rig, "claude")).toEqual([]);
    expect(coloured(rig, "user")).toEqual([]);
    rig.editor.commands.undo();
    expect(coloured(rig, "claude")).toEqual(["cart"]);
  });

  it("returns on an undo in the next editor too, where the edit is listed again", async () => {
    const rig = open("a cat sat");
    await edit(rig, "cat", "cart");
    rig.review.putBack(ids(rig));
    rig.review.destroy();
    rig.editor.destroy();
    const next = show(rig.doc);
    expect(next.review.items).toEqual([]);
    next.editor.commands.undo();
    expect(extractText(next.doc)).toBe("a cart sat");
    expect(coloured(next, "claude")).toEqual(["cart"]);
    settle(next);
    expect(next.review.items).toHaveLength(1);
  });

  it("stays on the AI's text beside what was put back", async () => {
    const rig = open("one two three");
    await edit(rig, "one", "1");
    await edit(rig, "three", "3");
    const first = directEditsOf(rig.doc).find((r) => r.after[0].text === "1");
    rig.review.putBack([first!.id]);
    expect(coloured(rig, "claude")).toEqual(["3"]);
  });
});

describe("keeping", () => {
  it("changes no text, and its Undo lists the edits again", async () => {
    const rig = open("one two three");
    await edit(rig, "one", "1");
    await edit(rig, "three", "3");
    settle(rig);
    const outcome = rig.review.keep(ids(rig));
    expect(outcome).toMatchObject({ action: "keep", count: 2 });
    expect(extractText(rig.doc)).toBe("1 two 3");
    expect(rig.review.items).toEqual([]);
    expect(rig.review.current).toBeNull();
    expect(outcome?.undo()).toBe(true);
    expect(rig.review.items).toHaveLength(2);
  });
});

it("hands an undone put-back to no other step when its paragraph is gone", async () => {
  const rig = open("one two\n\nthree");
  await edit(rig, "two", "2");
  rig.review.putBack(ids(rig));
  // Deleted and undone, so the paragraph is a copy, which Yjs still counts as changed.
  const { doc } = rig.editor.state;
  rig.editor.commands.deleteRange({ from: 0, to: doc.child(0).nodeSize });
  rig.editor.commands.undo();
  expect(extractText(rig.doc)).toBe("one two\nthree");
  deleteBlockElsewhere(rig, 0);
  const { redoStack } = undoHistoryOf(rig.doc);
  const held = () => redoStack.map((step) => [...step.meta.keys()].length);
  const before = held();
  rig.editor.commands.undo();
  expect(held()).toEqual(before);
});

describe("the Undo offered after putting back", () => {
  it("undoes it, once", async () => {
    const rig = open("one two");
    await edit(rig, "two", "2");
    const outcome = rig.review.putBack(ids(rig));
    expect(outcome?.undo()).toBe(true);
    expect(extractText(rig.doc)).toBe("one 2");
    expect(rig.review.items).toHaveLength(1);
    expect(outcome?.undo()).toBe(false);
  });

  it("refuses once the user typed something newer", async () => {
    const rig = open("one two");
    await edit(rig, "two", "2");
    const outcome = rig.review.putBack(ids(rig));
    type(rig, "one", "A");
    expect(outcome?.undo()).toBe(false);
    expect(extractText(rig.doc)).toBe("oneA two");
  });

  it("undoes nothing else once another window deleted the paragraph", async () => {
    const rig = open("one two\n\nthree four five");
    type(rig, "three", "!");
    await edit(rig, "two", "2");
    await edit(rig, "four", "4");
    await edit(rig, "five", "5");
    const outcome = rig.review.putBack([ids(rig)[0]]);
    rig.review.step(1);
    const shown = rig.review.current;
    expect(shown).toBe(rig.review.items[1]);
    deleteBlockElsewhere(rig, 0);
    expect(outcome?.undo()).toBe(false);
    expect(extractText(rig.doc)).toBe("three! 4 5");
    expect(rig.review.current?.record.id).toBe(shown?.record.id);
  });
});

describe("stepping", () => {
  it("goes in document order, wraps round, and marks the one shown", async () => {
    const rig = open("one two\n\nthree four");
    await edit(rig, "four", "");
    await edit(rig, "one", "1");
    settle(rig);
    const marks = () =>
      directEditMarksKey
        .getState(rig.editor.state)!
        .find()
        .map((d) => [d.from, d.to]);
    expect(marks()).toHaveLength(2);
    expect(rig.review.current?.record.after[0].text).toBe("1");
    rig.review.step(1);
    expect(rig.review.current?.record.after).toEqual([]);
    rig.review.step(1);
    expect(rig.review.current?.record.after[0].text).toBe("1");
    rig.review.step(-1);
    expect(rig.review.current?.record.after).toEqual([]);
    rig.review.destroy();
    expect(marks()).toEqual([]);
  });

  it("notices a new edit by itself", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rig = open("one two");
      expect(rig.review.items).toEqual([]);
      const pending = edit(rig, "two", "2");
      await vi.advanceTimersByTimeAsync(1000);
      await pending;
      await vi.advanceTimersByTimeAsync(1000);
      expect(rig.review.items).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Random AI edits, with random user edits between them. Whatever happens:
 * nothing throws, no word the user typed disappears, no original word comes
 * back twice, and with no user edits everything returns to the original.
 */
describe("random edits", () => {
  const WORDS = "alpha bravo charlie delta echo foxtrot golf hotel india juliett".split(" ");
  const pick = <T>(rnd: () => number, from: readonly T[]) => from[Math.floor(rnd() * from.length)];
  const countOf = (text: string, word: string) => text.split(word).length - 1;

  function randomDocument(rnd: () => number): string {
    let w = 0;
    const words = (count: number) =>
      Array.from({ length: count }, () => `${pick(rnd, WORDS)}${w++}.`).join(" ");
    return Array.from({ length: 4 }, () => {
      const kind = rnd();
      if (kind < 0.5) return words(5);
      if (kind < 0.6) return `## ${words(2)}`;
      return Array.from({ length: 3 }, () => `- ${words(2)}`).join("\n");
    }).join("\n\n");
  }

  async function randomAiEdit(rig: Rig, rnd: () => number, label: string) {
    const text = extractText(rig.doc);
    const items: number[] = [];
    let flat = 0;
    for (const block of rig.doc.getXmlFragment("default").toArray()) {
      const length = extractBlock(rig, flat);
      if ((block as Y.XmlElement).nodeName === "bulletList") items.push(flat);
      flat += length + 1;
    }
    const kind = rnd();
    if (kind < 0.15) {
      await client.callTool({
        name: "tandem_appendContent",
        arguments: { content: rnd() < 0.5 ? `new${label}` : `- new${label}\n- newer${label}` },
      });
      return;
    }
    if (kind < 0.4 && items.length > 0) {
      await client.callTool({
        name: "tandem_editList",
        arguments: {
          at: pick(rnd, items),
          ...(rnd() < 0.5 ? { op: "remove" } : { op: "insertAfter", markdown: `- in${label}` }),
        },
      });
      return;
    }
    // A refused range (a heading prefix) is simply an edit that did not happen.
    const from = Math.floor(rnd() * text.length);
    const to = Math.min(text.length, from + Math.floor(rnd() * 14));
    const newText = rnd() < 0.3 ? "" : `x${label}`;
    await client.callTool({ name: "tandem_edit", arguments: { from, to, newText } });
  }

  const extractBlock = (rig: Rig, from: number) => {
    const end = extractText(rig.doc).indexOf("\n", from);
    return (end === -1 ? extractText(rig.doc).length : end) - from;
  };

  function randomUserEdit({ editor }: Rig, rnd: () => number, word: string) {
    const spots: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.isTextblock) for (let i = 0; i <= node.content.size; i++) spots.push(pos + 1 + i);
    });
    const at = pick(rnd, spots);
    const kind = rnd();
    if (kind < 0.6) editor.view.dispatch(editor.state.tr.insertText(word, at));
    else if (kind < 0.8) {
      const tr = editor.state.tr;
      try {
        editor.view.dispatch(tr.split(at).insertText(word, at));
      } catch {
        // Not a place that can be split.
      }
    } else editor.commands.undo();
  }

  it.each(Array.from({ length: Number(process.env.SEEDS ?? 40) }, (_, i) => i))(
    "AI only, seed %i",
    async (seed) => {
      const rnd = mulberry32(seed);
      const rig = open(randomDocument(rnd));
      const original = shape(rig.doc);
      for (let i = 0; i < 6; i++) await randomAiEdit(rig, rnd, `${i};`);
      const count = ids(rig).length;
      if (count === 0) return;
      const edited = bodySignature(rig.doc);
      expect(rig.review.putBack(ids(rig))).toMatchObject({ count });
      expect(shape(rig.doc)).toBe(original);
      undoManager(rig.editor).undo();
      expect(bodySignature(rig.doc)).toBe(edited);
    },
  );

  it.each(Array.from({ length: Number(process.env.SEEDS ?? 60) }, (_, i) => i))(
    "AI and user, seed %i",
    async (seed) => {
      const rnd = mulberry32(1000 + seed);
      const rig = open(randomDocument(rnd));
      const originals = extractText(rig.doc).match(/[a-z]+\d+\./g) ?? [];
      for (let i = 0; i < 8; i++) {
        if (rnd() < 0.5) await randomAiEdit(rig, rnd, `${i};`);
        else randomUserEdit(rig, rnd, `U${i};`);
      }
      // Taking a Keep back can bring an edit in over one made since.
      if (seed % 3 === 0) {
        const kept = rig.review.keep(ids(rig).slice(0, 1));
        await randomAiEdit(rig, rnd, "8;");
        kept?.undo();
      }
      const before = extractText(rig.doc);
      if (seed % 2 === 0) rig.review.putBack(ids(rig));
      for (const id of ids(rig)) rig.review.putBack([id]);
      const after = extractText(rig.doc);
      for (let i = 0; i < 8; i++) {
        // Whole or cut in two by a later edit, what the user typed is still there.
        expect(countOf(after, `U${i};`), `U${i}`).toBeGreaterThanOrEqual(countOf(before, `U${i};`));
      }
      // Never twice, unless it already was: undoing a split paragraph can double text in Yjs itself.
      for (const word of originals) {
        const allowed = Math.max(1, countOf(before, word));
        expect(countOf(after, word), word).toBeLessThanOrEqual(allowed);
      }
    },
  );
});

it("reports a document that turns read-only, so the bar can disable putting back", async () => {
  const { editor } = open("one two three");
  const editable: boolean[] = [];
  const review = createDirectEditsReview(editor, {
    onChange: () => editable.push(editor.isEditable),
  });
  cleanups.push(() => review?.destroy());
  editable.length = 0;
  editor.setEditable(false);
  await vi.waitFor(() => expect(editable.at(-1)).toBe(false));
});
