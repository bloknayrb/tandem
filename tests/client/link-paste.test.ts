import { Editor } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { makeEditorProps } from "../../src/client/editor/editor-props";

// Build an editor whose schema IS the production editor's schema — the exact
// same `buildSchemaExtensions()` Editor.svelte uses — so link-mark assertions
// target the real `link` mark. See tests/client/markdown-paste.test.ts for
// the same pattern.
//
// `editorProps` (including `handlePaste`) comes straight from the production
// `makeEditorProps` factory (extracted from Editor.svelte into
// `src/client/editor/editor-props.ts`), driven through a REAL `paste` DOM
// event (ProseMirror's `editHandlers.paste` reads `event.clipboardData` and
// calls `view.someProp("handlePaste", ...)` — see prosemirror-view's
// `doPaste`), not just a unit-tested pure function or a hand-copied
// re-implementation.
function makeEditor(opts: { content: string }): {
  editor: Editor;
  schema: Schema;
  container: HTMLDivElement;
} {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const editor = new Editor({
    element: container,
    extensions: buildSchemaExtensions(),
    content: opts.content,
    editorProps: makeEditorProps(true),
  });
  return { editor, schema: editor.state.schema, container };
}

/** Dispatch a real `paste` ClipboardEvent carrying only `text/plain`. */
function pasteText(editor: Editor, text: string) {
  const dataTransfer = new DataTransfer();
  dataTransfer.setData("text/plain", text);
  const event = new ClipboardEvent("paste", {
    clipboardData: dataTransfer,
    bubbles: true,
    cancelable: true,
  });
  editor.view.dom.dispatchEvent(event);
}

/** Select the full text content of the (single-paragraph) doc. */
function selectAll(editor: Editor) {
  const { doc } = editor.state;
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(doc, 1, doc.content.size - 1)),
  );
}

function linkHrefsIn(editor: Editor): string[] {
  const hrefs: string[] = [];
  editor.state.doc.descendants((node) => {
    const link = node.marks.find((m) => m.type.name === "link");
    if (link) hrefs.push(link.attrs.href as string);
  });
  return hrefs;
}

let editor: Editor;
let container: HTMLDivElement;

afterEach(() => {
  editor?.destroy();
  container?.remove();
});

describe("Editor.svelte handlePaste: paste URL over selection creates a link", () => {
  beforeEach(() => {
    ({ editor, container } = makeEditor({ content: "<p>hello world</p>" }));
  });

  it("links the selected text and leaves the text content unchanged", () => {
    selectAll(editor);
    pasteText(editor, "https://example.com");

    expect(editor.state.doc.textContent).toBe("hello world");
    expect(linkHrefsIn(editor)).toContain("https://example.com");
  });

  it.each(["markdownFrontmatter", "markdownRaw", "markdownHtml"])(
    "puts it in as text in a %s block, which saves without its marks",
    (kind) => {
      const text = "---\nsource: old\n---";
      editor.commands.setContent({
        type: "doc",
        content: [
          { type: "paragraph", attrs: { [kind]: true }, content: [{ type: "text", text }] },
          { type: "paragraph", content: [{ type: "text", text: "Body" }] },
        ],
      });
      const at = 1 + text.indexOf("old");
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at, at + 3)),
      );
      pasteText(editor, "https://example.com");

      expect(editor.state.doc.child(0).textContent).toBe(
        text.replace("old", "https://example.com"),
      );
      expect(linkHrefsIn(editor)).toEqual([]);
    },
  );

  // #2631: every other case here also passes with our handler deleted, because
  // the stock Link extension's `linkOnPaste` links the same URLs. It does not
  // link one that ends in a full stop (linkify drops the stop, so the match is
  // not the whole paste), which many Wikipedia titles do.
  it("links a URL the stock Link paste handler does not recognize as a whole", () => {
    selectAll(editor);
    pasteText(editor, "https://en.wikipedia.org/wiki/Apple_Inc.");

    expect(editor.state.doc.textContent).toBe("hello world");
    expect(linkHrefsIn(editor)).toEqual(["https://en.wikipedia.org/wiki/Apple_Inc."]);
  });

  it("rejects an unsafe scheme (javascript:) and falls through to normal paste, replacing the selection with no link mark", () => {
    selectAll(editor);
    pasteText(editor, "javascript:alert(1)");

    expect(linkHrefsIn(editor)).toEqual([]);
    // Falls through to the browser/ProseMirror default paste path, which
    // replaces the selection with the pasted text.
    expect(editor.state.doc.textContent).toBe("javascript:alert(1)");
  });

  it("inserts the URL as plain text (no link mark required) when the selection is empty", () => {
    editor.commands.setTextSelection(1); // collapsed, start of "hello world"
    pasteText(editor, "https://example.com");

    expect(editor.state.doc.textContent).toBe("https://example.comhello world");
  });

  it("falls through to normal paste for text containing whitespace", () => {
    selectAll(editor);
    pasteText(editor, "https://a.com and more");

    // Our handler bails (whitespace present) so this falls to the normal
    // paste path, which replaces the selection with the pasted text. Link's
    // OWN paste/autolink plugin may still mark a URL-shaped substring within
    // that fallback — that's independent, pre-existing behavior, not
    // something this handler controls either way.
    expect(editor.state.doc.textContent).toBe("https://a.com and more");
  });
});

describe("Editor.svelte handlePaste: paste URL over selection inside a code block (F4)", () => {
  beforeEach(() => {
    ({ editor, container } = makeEditor({
      content: "<pre><code>const url = placeholder</code></pre>",
    }));
  });

  it("rejects the link mark (forbidden inside a code block) and falls through to normal paste, replacing the selection with no link mark", () => {
    selectAll(editor);
    pasteText(editor, "https://example.com");

    // `addMark` produces zero steps here (the codeBlock schema forbids the
    // link mark), so our handler returns false without dispatching. Control
    // falls through to Link's own pasteHandler plugin (which also declines
    // inside a code block) and then to clipboardTextParser, which inserts
    // the pasted URL as plain text — mirroring the `javascript:`
    // fallthrough case above.
    expect(linkHrefsIn(editor)).toEqual([]);
    expect(editor.state.doc.textContent).toBe("https://example.com");
  });
});
