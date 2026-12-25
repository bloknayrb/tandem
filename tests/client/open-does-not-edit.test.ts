/**
 * Showing a file in the editor must not change it (#2362).
 *
 * The server counts every change to the document body as an unsaved edit,
 * whoever made it, and the autosave then writes the file. So an editor plugin
 * that "repairs" or decorates the document when it first arrives marks a file
 * nobody touched as unsaved, and can rewrite it. Two did: Tiptap's autolink, and
 * the table repair of prosemirror-tables on a table with short rows.
 *
 * Any plugin that does so again fails here, for the constructs in `FIXTURES`;
 * the coverage test at the end keeps that list up with the schema. The whole
 * editor in a real browser is `tests/e2e/open-does-not-dirty.spec.ts`.
 */

import { type AnyExtension, Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import Link from "@tiptap/extension-link";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { MathInputExtension } from "../../src/client/editor/extensions/math-input";
import { MathViewExtension } from "../../src/client/editor/extensions/math-view";
import { PlaintextBreaksExtension } from "../../src/client/editor/extensions/plaintext-breaks";
import { PmdMarksExtension } from "../../src/client/editor/extensions/pmd-marks";
import { SoftWrapExtension } from "../../src/client/editor/extensions/soft-wrap";
import { loadMarkdown, mdParser, saveMarkdown } from "../../src/server/file-io/markdown";
import { mdastToYDoc } from "../../src/server/file-io/mdast-ydoc";

const FIXTURES: Array<[string, string]> = [
  ["a title that is a file name", "# README.md\n\nHello.\n"],
  ["a title that ends in a site", "# About example.com\n\nHello.\n"],
  ["a file name closing the only paragraph", "See notes.md\n"],
  ["a bare address with a space after it", "Go to https://example.com today.\n\nBye.\n"],
  ["links", "[a](b.md) and <https://example.com> and [c ](https://example.com) d\n"],
  ["marks", "*a* **b** ~~c~~ `d` ***e***\n\nline  \nbreak\\\nagain\n"],
  ["wrapped lines", "one line\nand the next\nand www.example.com\n"],
  ["a short row", "| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 |\n"],
  ["two short rows in a row", "| a | b |\n|---|---|\n| 3 |\n| 4 |\n"],
  ["a row wider than the header", "| a |\n|---|\n| 1 | 2 |\n| 1 |\n"],
  [
    "a short row in a list and a quote",
    "- x\n\n  | a | b |\n  |---|---|\n  | 1 |\n\n> | a | b |\n> |--|--|\n> | 1 |\n",
  ],
  ["an even table", "| a | b |\n|:--|--:|\n| 1 | 2 |\n"],
  ["lists", "- a\n  - b\n\n- [ ] c\n- [x] d\n\n3. e\n4. f\n"],
  ["odd containers", "-\n- > q\n- # h\n\n>\n\n- ```\n  c\n  ```\n"],
  ["quote, rule and code", "> q\n\n***\n\n```js title=x\nconst a = 1;\n```\n\n    indented\n"],
  ["images", "![a](a.png)\n\ntext ![b](b.png) text\n"],
  ["front matter", "---\ntitle: README.md\n---\n\n# T\n"],
  [
    "html, footnotes and definitions",
    "<div>x</div>\n\na[^1] <b>c</b> [d][e]\n\n[^1]: note\n\n[e]: https://example.com\n",
  ],
  ["math", "A $x_{a}$ and\n\n$$\na \\\\ b\n$$\n\ncosts $5\n"],
  ["an empty file", ""],
];

const format = { getFormat: () => "md" };
/** The editor's extensions that can write and need no running app (`Editor.svelte`). */
const extensions = (): AnyExtension[] => [
  ...buildSchemaExtensions(),
  PlaintextBreaksExtension.configure(format),
  PmdMarksExtension.configure(format),
  MathViewExtension.configure(format),
  MathInputExtension.configure(format),
  SoftWrapExtension.configure(format),
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

function mount(doc: Y.Doc, exts = extensions()): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: [...exts, Collaboration.configure({ document: doc })],
  });
  cleanups.push(() => {
    editor.destroy();
    element.remove();
  });
  return editor;
}

const serverDoc = (load: (doc: Y.Doc) => void): Y.Doc => {
  const doc = new Y.Doc();
  load(doc);
  return doc;
};

/** The body changes this tab makes itself: what it would send to the server. */
function watchOwnEdits(doc: Y.Doc): string[] {
  const own: string[] = [];
  doc.getXmlFragment("default").observeDeep((_events, tx) => {
    if (tx.origin !== "server") own.push(doc.getXmlFragment("default").toString());
  });
  return own;
}

/** Show `server`'s document in an editor, as a tab does; returns what the tab wrote back. */
function show(server: Y.Doc, arrives: "before" | "after", exts?: AnyExtension[]): string[] {
  const tab = new Y.Doc();
  const own = watchOwnEdits(tab);
  const sync = () => Y.applyUpdate(tab, Y.encodeStateAsUpdate(server), "server");
  if (arrives === "before") sync();
  const editor = mount(tab, exts);
  if (arrives === "after") sync();
  // The write-back runs on the next view update, so there has to be one.
  editor.commands.setTextSelection(1);
  editor.view.dispatch(editor.state.tr.setMeta("addToHistory", false));
  return own;
}

describe("showing a file does not change it", () => {
  describe.each(FIXTURES)("%s", (_name, markdown) => {
    it.each(["before", "after"] as const)("when it arrives %s the editor", (arrives) => {
      const server = serverDoc((doc) => loadMarkdown(doc, markdown));
      expect(show(server, arrives)).toEqual([]);
      // A second editor on the page is not the first one's twin: ProseMirror
      // numbers its plugin keys.
      expect(show(server, arrives)).toEqual([]);
    });
  });

  it("covers every node and mark a Markdown file can hold", () => {
    const seen = new Set<string>();
    for (const [, markdown] of FIXTURES) {
      const editor = mount(serverDoc((doc) => loadMarkdown(doc, markdown)));
      editor.state.doc.descendants((node) => {
        seen.add(node.type.name);
        for (const mark of node.marks) seen.add(mark.type.name);
      });
    }
    const { schema } = mount(new Y.Doc());
    // Only a Word import or the editor itself makes these.
    const notFromMarkdown = ["doc", "underline", "superscript", "subscript", "highlight"];
    notFromMarkdown.push("footnote-ref");
    const all = [...Object.keys(schema.nodes), ...Object.keys(schema.marks)];
    expect(all.filter((n) => !seen.has(n) && !notFromMarkdown.includes(n))).toEqual([]);
  });

  describe("and this test can tell", () => {
    it("stock autolink edits a file on arrival", () => {
      const stock = extensions().map((e) => (e.name === "link" ? Link : e));
      const server = serverDoc((doc) => loadMarkdown(doc, "# README.md\n\nHello.\n"));
      expect(show(server, "before", stock).at(-1)).toContain("http://README.md");
    });

    it("an uneven table is repaired, on the wrong side", () => {
      const source = "| a | b |\n|---|---|\n| 3 |\n| 4 |\n";
      const server = serverDoc((doc) =>
        mdastToYDoc(doc, mdParser.parse(source, { evenTables: false })),
      );
      const tab = new Y.Doc();
      Y.applyUpdate(tab, Y.encodeStateAsUpdate(server));
      mount(tab).commands.setTextSelection(1);
      expect(saveMarkdown(tab)).toContain("| | 4 |");
    });
  });
});

describe("links are still made from what the user types", () => {
  const typeInto = (markdown: string, text: string): Editor => {
    const doc = serverDoc((d) => loadMarkdown(d, markdown));
    const editor = mount(doc);
    for (const char of text) {
      editor.view.dispatch(editor.state.tr.insertText(char, editor.state.doc.content.size - 1));
    }
    return editor;
  };

  it("an address", () => {
    expect(typeInto("Hello\n", " example.com ").getHTML()).toContain('href="http://example.com"');
  });

  it("but not a Markdown file's name", () => {
    expect(typeInto("Hello\n", " README.md ").getHTML()).not.toContain("<a");
  });
});
