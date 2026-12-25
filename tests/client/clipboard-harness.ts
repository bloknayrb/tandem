/** An editor wired the way `Editor.svelte` wires one, and the file it would save. */

import { Editor } from "@tiptap/core";
import type { Slice } from "@tiptap/pm/model";
import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { afterEach, expect } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { makeEditorProps, PASTE_RULES } from "../../src/client/editor/editor-props";
import { saveMarkdown } from "../../src/server/file-io/markdown";
import { editorRoundTrip } from "./editor-roundtrip-harness";

const live: Editor[] = [];
afterEach(() => {
  while (live.length > 0) {
    const editor = live.pop();
    const holder = editor?.options.element as HTMLElement | undefined;
    editor?.destroy();
    holder?.remove?.();
  }
});

export function editorFor(format: string | undefined, content = "<p></p>"): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: buildSchemaExtensions(),
    editorProps: makeEditorProps(true, () => format),
    enablePasteRules: PASTE_RULES,
    content,
  });
  live.push(editor);
  return editor;
}

/** An editor showing the file `md`. */
export function editorOn(md: string, format = "md"): Editor {
  const editor = editorFor(format);
  editor.commands.setContent(editorRoundTrip(md, { edit: false }).attached.toJSON());
  return editor;
}

/** The `.md` file this editor's document saves as. */
export function saved(editor: Editor): string {
  const doc = new Y.Doc();
  prosemirrorToYXmlFragment(editor.state.doc, doc.getXmlFragment("default"));
  const md = saveMarkdown(doc);
  doc.destroy();
  return md;
}

export interface Clip {
  html?: string;
  text?: string;
  other?: Record<string, string>;
}

function transfer({ html, text, other }: Clip): DataTransfer {
  const data = new DataTransfer();
  if (html !== undefined) data.setData("text/html", html);
  if (text !== undefined) data.setData("text/plain", text);
  for (const [type, value] of Object.entries(other ?? {})) data.setData(type, value);
  return data;
}

/** A paste event, through every handler ProseMirror and Tiptap have for one. */
export function paste(editor: Editor, clip: Clip): void {
  editor.view.dom.dispatchEvent(
    new ClipboardEvent("paste", {
      clipboardData: transfer(clip),
      bubbles: true,
      cancelable: true,
    }),
  );
}

/** What a copy of the selection writes to the clipboard. */
export function copy(editor: Editor): { html: string; text: string; slice: Slice } {
  const { dom, text, slice } = editor.view.serializeForClipboard(editor.state.selection.content());
  expect(dom.innerHTML).not.toBe("");
  return { html: dom.innerHTML, text, slice };
}

export function caretAt(editor: Editor, at?: number): void {
  editor.commands.setTextSelection(at ?? editor.state.doc.content.size - 1);
}
