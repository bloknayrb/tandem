// @vitest-environment happy-dom

import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { AnnotationExtension } from "../../src/client/editor/extensions/annotation";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants";

let editor: Editor | undefined;
afterEach(() => editor?.destroy());

/** The text the browser holds inside the comment's mark. */
function marked(from: number, to: number): string[] {
  const ydoc = new Y.Doc();
  loadMarkdown(ydoc, "one \u{1f600} two\n");
  ydoc.getMap(Y_MAP_ANNOTATIONS).set("c", {
    id: "c",
    author: "user",
    type: "comment",
    content: "x",
    status: "pending",
    timestamp: 0,
    range: { from, to },
  });
  editor = new Editor({
    extensions: [
      ...buildSchemaExtensions(),
      Collaboration.configure({ document: ydoc }),
      AnnotationExtension.configure({ ydoc }),
    ],
  });
  return [...editor.view.dom.querySelectorAll("[data-annotation-id=c]")].map(
    (el) => el.textContent ?? "",
  );
}

describe("a comment whose stored range ends inside an emoji", () => {
  it("is drawn over the whole emoji", () => {
    expect(marked(0, 5)).toEqual(["one \u{1f600}"]);
    editor?.destroy();
    expect(marked(5, 10)).toEqual(["\u{1f600} two"]);
  });

  it("is still not drawn when it covers nothing", () => {
    expect(marked(5, 5)).toEqual([]);
  });
});
