// @vitest-environment happy-dom
/**
 * The editor half of #2618: warns as a document nears what can be synced, and
 * refuses one large change that would pass it. `MAX_FILE_SIZE` is mocked to
 * 16 KiB: the warning comes at 48 KiB of state, the limit at 60 KiB.
 */

import { Editor } from "@tiptap/core";
import { Plugin, TextSelection } from "@tiptap/pm/state";
import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/shared/constants"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/shared/constants")>()),
  MAX_FILE_SIZE: 16 * 1024,
}));

import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";
import {
  FindReplaceExtension,
  replaceActive,
  replaceAll,
  whyPartial,
} from "../../src/client/editor/extensions/find-replace";
import { SizeGuardExtension, warnAsItGrows } from "../../src/client/editor/extensions/size-guard";
import { insertChatMarkdown } from "../../src/client/panels/chat-insert";
import { MAX_DOCUMENT_STATE_BYTES } from "../../src/shared/sync-limits";
import type { TandemNotification } from "../../src/shared/types";

let editor: Editor;
let ydoc: Y.Doc;
let notices: TandemNotification[];

function open(html: string): void {
  ydoc = new Y.Doc();
  notices = [];
  editor = new Editor({
    extensions: [
      ...buildSchemaExtensions(),
      editorCollaboration(ydoc),
      FindReplaceExtension,
      SizeGuardExtension.configure({ ydoc, onNotify: (n) => notices.push(n) }),
    ],
  });
  editor.commands.setContent(html);
}

afterEach(() => editor?.destroy());

const text = (n: number) => `<p>${"y".repeat(n)}</p>`;
const stateBytes = () => Y.encodeStateAsUpdate(ydoc).byteLength;
const told = () => notices.map((n) => n.dedupKey);

describe("refusing a large change", () => {
  it("refuses a paste that would pass the limit, whole, and says so", async () => {
    open(text(45_000));
    const before = editor.state.doc;
    editor.commands.insertContentAt(0, text(20_000));
    expect(editor.state.doc).toBe(before);
    await Promise.resolve();
    expect(told()).toEqual(["document-size:refused"]);
    expect(notices[0].message).toMatch(/it was not made/);
  });

  it("lets a large change that fits through", () => {
    open(text(20_000));
    editor.commands.insertContentAt(0, text(20_000));
    expect(editor.state.doc.childCount).toBe(2);
    expect(stateBytes()).toBeLessThan(MAX_DOCUMENT_STATE_BYTES);
  });

  it("counts an image's embedded data", () => {
    open(text(45_000));
    const before = editor.state.doc;
    const src = `data:image/png;base64,${"A".repeat(20_000)}`;
    editor.commands.insertContentAt(0, { type: "image", attrs: { src } });
    expect(editor.state.doc).toBe(before);
  });

  it("counts blocks a restyle writes again", () => {
    open(text(40_000));
    const before = editor.state.doc;
    editor.commands.selectAll();
    editor.commands.setHeading({ level: 1 });
    expect(editor.state.doc).toBe(before);
    editor.commands.toggleBlockquote();
    expect(editor.state.doc).toBe(before);
  });

  it("allows ticking an item or changing a level in a block that would not fit twice", () => {
    open(`<h1>${"y".repeat(40_000)}</h1>`);
    editor.view.dispatch(editor.state.tr.setNodeMarkup(0, undefined, { level: 2 }));
    expect(editor.state.doc.firstChild?.attrs.level).toBe(2);
    expect(stateBytes()).toBeLessThan(MAX_DOCUMENT_STATE_BYTES);
  });

  it("never refuses typing, deleting or undo", () => {
    open(text(58_000));
    ydoc.getMap("filler").set("x", "f".repeat(5000));
    expect(stateBytes()).toBeGreaterThan(MAX_DOCUMENT_STATE_BYTES);
    editor.view.dispatch(editor.state.tr.insertText("typed", 1));
    expect(editor.getText()).toMatch(/^typed/);
    editor.view.dispatch(editor.state.tr.delete(1, 50_000));
    expect(editor.getText().length).toBeLessThan(10_000);
    editor.commands.undo();
    // One undo step, back to the empty document; redo writes it all again.
    expect(editor.getText()).toBe("");
    editor.commands.redo();
    expect(editor.getText().length).toBeGreaterThan(5000);
  });

  it("never refuses a change from the shared document", () => {
    open(text(45_000));
    const other = new Editor({ extensions: buildSchemaExtensions(), content: text(20_000) });
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(ydoc));
    const scratch = new Y.Doc();
    prosemirrorToYXmlFragment(other.state.doc, scratch.getXmlFragment("default"));
    const block = scratch.getXmlFragment("default").get(0) as Y.XmlElement;
    remote.getXmlFragment("default").insert(0, [block.clone()]);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote));
    other.destroy();
    expect(editor.state.doc.childCount).toBe(2);
  });
});

describe("a refused change is not reported as made", () => {
  const long = "w".repeat(20_000);

  it("by Replace and Replace all", async () => {
    open(`<p>cat</p>${text(45_000)}`);
    editor.commands.setTextSelection(1);
    editor.commands.find({
      query: "cat",
      caseSensitive: false,
      wholeWord: false,
      regexMode: false,
    });
    const before = editor.state.doc;
    expect(replaceActive(editor.view, long)).toBe(false);
    expect(await replaceAll(editor.view, long)).toEqual({
      replaced: 0,
      partial: true,
      tooLarge: true,
    });
    expect(editor.state.doc).toBe(before);
    expect(await replaceAll(editor.view, "dog")).toEqual({ replaced: 1, partial: false });
  });

  it("by a Replace all whose batches would each fit", async () => {
    const lines = "<p>cat</p>".repeat(500);
    open(`${lines}${text(10_000)}`);
    editor.commands.find({
      query: "cat",
      caseSensitive: false,
      wholeWord: false,
      regexMode: false,
    });
    const before = editor.state.doc;
    // 95 characters x 100 matches is under what the filter looks at.
    const result = await replaceAll(editor.view, "d".repeat(95));
    expect(result).toEqual({ replaced: 0, partial: true, tooLarge: true });
    expect(editor.state.doc).toBe(before);
    expect(told()).toContain("document-size:refused");
  });

  it("by a Replace all another plugin refuses, without blaming the size", async () => {
    open("<p>cat</p>");
    editor.registerPlugin(new Plugin({ filterTransaction: (tr) => !tr.docChanged }));
    editor.commands.find({
      query: "cat",
      caseSensitive: false,
      wholeWord: false,
      regexMode: false,
    });
    const result = await replaceAll(editor.view, "dog");
    expect(result).toEqual({ replaced: 0, partial: true, refused: true });
    expect(whyPartial(result, 1)).not.toMatch(/room|re-run/);
  });

  it("by Insert in chat", () => {
    open(text(45_000));
    expect(insertChatMarkdown(editor, long, "claude", "md")).toBe(false);
    expect(insertChatMarkdown(editor, "short", "claude", "md")).toBe(true);
  });
});

describe("warning as a document grows", () => {
  it("comes before the refusal when the document grows by pasting", async () => {
    open(text(30_000));
    for (let i = 0; i < 8; i++) {
      editor.commands.insertContentAt(0, text(10_000));
      await Promise.resolve();
    }
    expect(told()[0]).toBe("document-size:near");
    expect(told()).toContain("document-size:refused");
  });

  const grow = (doc: Y.Doc, n: number) =>
    doc.getMap("filler").set(`k${Math.random()}`, "f".repeat(n));

  it("warns at once about a document that opened near the limit, and not again", () => {
    const doc = new Y.Doc();
    grow(doc, 52_000);
    const seen: TandemNotification[] = [];
    warnAsItGrows(doc, (n) => seen.push(n))();
    warnAsItGrows(doc, (n) => seen.push(n))();
    expect(seen.map((n) => n.dedupKey)).toEqual(["document-size:near"]);
  });

  it("says it only once when the document is already past the limit", () => {
    const doc = new Y.Doc();
    grow(doc, 70_000);
    const seen: TandemNotification[] = [];
    warnAsItGrows(doc, (n) => seen.push(n))();
    warnAsItGrows(doc, (n) => seen.push(n))();
    expect(seen.map((n) => n.dedupKey)).toEqual(["document-size:full"]);
  });

  it("measures again only after another megabyte, then tells", () => {
    const doc = new Y.Doc();
    const seen: string[] = [];
    const stop = warnAsItGrows(doc, (n) => seen.push(n.dedupKey as string));
    grow(doc, 100_000);
    expect(seen).toEqual([]);
    grow(doc, 500_000);
    expect(seen).toEqual(["document-size:full"]);
    stop();
  });
});

it("places the caret where it was after a refusal", () => {
  open(text(45_000));
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 5)));
  editor.commands.insertContentAt(0, text(20_000));
  expect(editor.state.selection.from).toBe(5);
});
