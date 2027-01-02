import { type AnyExtension, Editor, type JSONContent } from "@tiptap/core";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { PmdViewExtension } from "../../src/client/editor/extensions/pmd-view";

/** An editor on the page, for tests of what is drawn over a note's text. */

const editors: Editor[] = [];

/** For `afterEach`. */
export function closeNotes(): void {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
}

export type Run = string | [text: string, mark: string] | { type: "hardBreak" };

export const para = (...runs: Run[]): JSONContent => ({
  type: "paragraph",
  content: runs.map((r) => {
    if (typeof r === "string") return { type: "text", text: r };
    if (!Array.isArray(r)) return r;
    const attrs = r[1] === "link" ? { attrs: { href: "a.md" } } : {};
    return { type: "text", text: r[0], marks: [{ type: r[1], ...attrs }] };
  }),
});

export interface NoteOptions {
  format?: string;
  editable?: boolean;
}

/** The caret starts at the end of the last block. */
export function openNote(
  content: JSONContent[],
  extensions: (getFormat: () => string) => AnyExtension[],
  { format = "md", editable = true }: NoteOptions = {},
) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const getFormat = () => format;
  const editor = new Editor({
    element,
    editable,
    content: { type: "doc", content },
    extensions: [
      ...buildSchemaExtensions(),
      PmdViewExtension.configure({ getFormat }),
      ...extensions(getFormat),
    ],
  });
  editors.push(editor);
  const all = (selector: string) => [...editor.view.dom.querySelectorAll<HTMLElement>(selector)];
  const texts = (selector: string) => all(selector).map((e) => e.textContent);
  const caret = (at: number) => editor.commands.setTextSelection(at);
  caret(editor.state.doc.content.size - 1);
  return { editor, all, texts, caret };
}
