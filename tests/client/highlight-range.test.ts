// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canClearRange, highlightRange } from "../../src/client/editor/toolbar/highlight-range";
import type { RemoveHighlights } from "../../src/client/editor/toolbar/highlight-toggle";
import type { Annotation } from "../../src/shared/types";
import { getAnnotationsMap, makeEmptyDoc } from "../helpers/ydoc-factory";

let editor: Editor;
afterEach(() => editor.destroy());

describe("highlightRange", () => {
  it("stores flat offsets, and the same span clears what it wrote", () => {
    editor = new Editor({ extensions: [StarterKit], content: "<h2>Title</h2><p>Body text</p>" });
    const doc = makeEmptyDoc();
    // "Title" is PM 1..6, and flat 3..8 behind its "## " prefix.
    const span = { from: 1, to: 6 };
    const remove = vi.fn<RemoveHighlights>(async () => ({}));

    expect(canClearRange(editor, doc, span)).toBe(false);
    highlightRange(editor, doc, span, "green", remove);
    const [stored] = [...getAnnotationsMap(doc).values()] as Annotation[];
    expect(stored.range).toEqual({ from: 3, to: 8 });
    expect(stored.color).toBe("green");

    expect(canClearRange(editor, doc, span)).toBe(true);
    expect(canClearRange(editor, doc, { from: 1, to: 5 })).toBe(false);
    highlightRange(editor, doc, span, null, remove);
    expect(remove).toHaveBeenCalledOnce();
    // The delete is on its way, so there is nothing left to offer to remove.
    expect(canClearRange(editor, doc, span)).toBe(false);
  });

  it("does nothing for a collapsed selection", () => {
    editor = new Editor({ extensions: [StarterKit], content: "<p>Body</p>" });
    const doc = makeEmptyDoc();
    highlightRange(editor, doc, { from: 2, to: 2 }, "pink", async () => ({}));
    expect(getAnnotationsMap(doc).size).toBe(0);
  });
});
