import { type AnyExtension, Editor } from "@tiptap/core";
import type { EditorProps } from "@tiptap/pm/view";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { makeEditorProps } from "../../src/client/editor/editor-props";

/**
 * A5 (spellcheck) — editor-level checks. Despite the file's name, nothing here
 * tests smart typography (A4) any more: its only coverage is the e2e spec below.
 *
 * Editor.svelte passes a `makeEditorProps` factory to `editor.setOptions`
 * (spellcheck, no rebuild needed). Driving a reactive settings-backed
 * Editor.svelte instance in happy-dom is awkward (needs a real Y.Doc +
 * HocuspocusProvider), so this test exercises the underlying mechanism
 * directly: constructing a Tiptap `Editor` with the editorProps shape
 * `Editor.svelte` produces, at both settings values. A4 (smart typography)
 * is wired by a `$derived` read inside Editor.svelte's rebuild `$effect`;
 * that gate, and the DOM `spellcheck` toggle, are covered end to end in
 * `tests/e2e/settings-modal.spec.ts`.
 */

const mounted: Array<{ editor: Editor; container: HTMLDivElement }> = [];

function mount(extensions: AnyExtension[], editorProps?: EditorProps): Editor {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const editor = new Editor({
    element: container,
    extensions,
    // v3's createView reads `editorProps.dispatchTransaction`
    // unconditionally — explicit undefined explodes. Default to `{}`.
    editorProps: editorProps ?? {},
  });
  mounted.push({ editor, container });
  return editor;
}

afterEach(() => {
  for (const { editor, container } of mounted.splice(0)) {
    editor.destroy();
    container.remove();
  }
});

describe("A5: spellcheck editorProps attribute", () => {
  it('emits spellcheck="true" on the editor root when spellcheck is on (default)', () => {
    const editor = mount(buildSchemaExtensions(), makeEditorProps(true));
    expect(editor.view.dom.getAttribute("spellcheck")).toBe("true");
  });

  it('emits spellcheck="false" on the editor root when spellcheck is off', () => {
    const editor = mount(buildSchemaExtensions(), makeEditorProps(false));
    expect(editor.view.dom.getAttribute("spellcheck")).toBe("false");
  });

  it("setOptions swaps the attribute without destroying the editor", () => {
    const editor = mount(buildSchemaExtensions(), makeEditorProps(true));
    expect(editor.view.dom.getAttribute("spellcheck")).toBe("true");

    editor.setOptions({ editorProps: makeEditorProps(false) });
    expect(editor.isDestroyed).toBe(false);
    expect(editor.view.dom.getAttribute("spellcheck")).toBe("false");
  });
});
