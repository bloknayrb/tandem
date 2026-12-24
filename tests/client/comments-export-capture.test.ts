// @vitest-environment happy-dom

/**
 * What the dialog is given, taken from a live editor synced to a real Y.Doc:
 * the right document's text, frozen at the moment of opening.
 */

import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { afterEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { renderCommentsExport } from "../../src/client/panels/comments-export";
import { captureCommentsExport } from "../../src/client/panels/comments-export-capture";
import { USER_NAME_KEY } from "../../src/shared/constants";
import type { Annotation, AnnotationReply } from "../../src/shared/types";
import { range } from "../helpers/positions";
import { makeAnnotation, makeMarkdownDoc } from "../helpers/ydoc-factory";

const live: Editor[] = [];
afterEach(() => {
  while (live.length > 0) live.pop()?.destroy();
  localStorage.clear();
});

function editorOn(ydoc: Y.Doc): Editor {
  const editor = new Editor({
    extensions: [...buildSchemaExtensions(), Collaboration.configure({ document: ydoc })],
  });
  live.push(editor);
  return editor;
}

const note = (id: string, from: number, to: number, textSnapshot: string) =>
  makeAnnotation({
    id,
    type: "note",
    author: "user",
    audience: "private",
    content: `about ${textSnapshot}`,
    range: range(from, to),
    textSnapshot,
  });

function capture(editor: Editor | null, ydoc: Y.Doc, annotations: Annotation[]) {
  return captureCommentsExport({
    fileName: "plan.md",
    editor,
    ydoc,
    annotations,
    repliesById: new Map(),
  });
}

const ALL = { includeNotes: true, includeHighlights: true, includeResolved: true };

describe("captureCommentsExport", () => {
  it("quotes the document and lists items in document order", () => {
    const ydoc = makeMarkdownDoc("alpha beta gamma");
    const snapshot = capture(editorOn(ydoc), ydoc, [
      note("z", 11, 16, "gamma"),
      note("a", 0, 5, "alpha"),
    ]);
    expect(snapshot?.items.map((i) => i.quote.live)).toEqual(["alpha", "gamma"]);
    expect(snapshot?.date).toMatch(/^\d{4}-\d\d-\d\d$/);
  });

  it("refuses while the editor still shows another document", () => {
    const shown = makeMarkdownDoc("the other document");
    const active = makeMarkdownDoc("alpha");
    expect(capture(editorOn(shown), active, [])).toBeNull();
    expect(capture(null, active, [])).toBeNull();
  });

  it("does not change after it is taken", () => {
    const ydoc = makeMarkdownDoc("alpha beta gamma");
    const editor = editorOn(ydoc);
    const list = [note("a", 0, 5, "alpha")];
    const snapshot = capture(editor, ydoc, list);
    if (!snapshot) throw new Error("no snapshot");
    const before = renderCommentsExport(snapshot, ALL);
    list.push(note("b", 6, 10, "beta"));
    editor.commands.setContent("<p>rewritten</p>");
    expect(renderCommentsExport(snapshot, ALL)).toBe(before);
  });

  it("survives records with junk where text belongs", () => {
    const ydoc = makeMarkdownDoc("alpha");
    const junk = {
      ...note("a", 0, 5, "alpha"),
      content: 7,
      suggestedText: null,
      color: 1,
      importSource: { author: 3 },
    } as unknown as Annotation;
    const snapshot = captureCommentsExport({
      fileName: "plan.md",
      editor: editorOn(ydoc),
      ydoc,
      annotations: [junk],
      repliesById: new Map([
        [
          "a",
          [{ id: "r", annotationId: "a", author: "import", importAuthor: 4, suggestedText: 5 }],
        ],
      ]) as unknown as ReadonlyMap<string, AnnotationReply[]>,
    });
    if (!snapshot) throw new Error("no snapshot");
    expect(renderCommentsExport(snapshot, ALL)).toContain("## 1. Note (open)");
  });

  it("uses the display name only when one was set", () => {
    const ydoc = makeMarkdownDoc("alpha");
    const editor = editorOn(ydoc);
    expect(capture(editor, ydoc, [])?.userName).toBeNull();
    localStorage.setItem(USER_NAME_KEY, "Dana");
    expect(capture(editor, ydoc, [])?.userName).toBe("Dana");
  });
});
