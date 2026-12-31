import { type AnyExtension, Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";

/**
 * The editor schema MUST register a mark for every name a stored document can
 * hold. If it doesn't, y-prosemirror's sync (`createTextNodesFromYText`) hits an
 * unregistered mark, its catch deletes the whole offending `Y.XmlText`, and the
 * deletion propagates to disk — silent content loss, NOT a crash. That's why the
 * load-bearing assertion below drives a REAL Collaboration sync of marked content
 * rather than only checking that the mark types exist (a
 * registered-but-attrs-incompatible mark would still throw on sync). The CONTROL
 * test proves the guard isn't a tautology: a schema missing marks (bare
 * StarterKit: superscript/subscript under v3) drops the text on the same path.
 */

/** One run per inline mark: its text, the mark's name and its attributes. */
const MARKED_RUNS: Array<[text: string, mark: string, attrs: Record<string, unknown>]> = [
  ["bold", "bold", {}],
  ["italic", "italic", {}],
  ["strike", "strike", {}],
  ["code", "code", {}],
  ["link", "link", { href: "https://example.com" }],
  ["under", "underline", {}],
  ["sup", "superscript", {}],
  ["sub", "subscript", {}],
];

/** One paragraph, one `Y.XmlText`, one run per mark, seeded straight into the Y.Doc. */
function markedDoc(): Y.Doc {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  ydoc.getXmlFragment("default").insert(0, [paragraph]);
  paragraph.insert(0, [text]);
  text.insert(0, "plain ", {});
  for (const [run, mark, attrs] of MARKED_RUNS) {
    text.insert(text.length, run, { [mark]: attrs });
    text.insert(text.length, " ", { [mark]: null });
  }
  return ydoc;
}

const mounted: Array<{ editor: Editor; container: HTMLDivElement }> = [];

function mount(extensions: AnyExtension[], ydoc?: Y.Doc): Editor {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const editor = new Editor({
    element: container,
    extensions: ydoc ? [...extensions, editorCollaboration(ydoc)] : extensions,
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

describe("editor schema ⊇ inline marks", () => {
  it("registers a mark type for every inline mark (cheap secondary signal)", () => {
    const editor = mount(buildSchemaExtensions());
    for (const [, mark] of MARKED_RUNS) {
      expect(editor.state.schema.marks[mark], `schema must register mark "${mark}"`).toBeDefined();
    }
  });

  it("survives a real Collaboration sync of every marked run without losing content", () => {
    const ydoc = markedDoc();
    const editor = mount(buildSchemaExtensions(), ydoc);

    const html = editor.getHTML();
    // Every run's TEXT survived the sync (not deleted by y-prosemirror's catch).
    for (const word of ["plain", ...MARKED_RUNS.map(([run]) => run)]) {
      expect(html, `"${word}" must survive sync`).toContain(word);
    }
    // ...and the new marks round-trip as their tags.
    expect(html).toMatch(/<u>/);
    expect(html).toMatch(/<sup>/);
    expect(html).toMatch(/<sub>/);
    // The Y.Doc itself was not mutated by a sync-time deletion.
    expect(ydoc.getXmlFragment("default").toString()).toContain("under");
  });

  it("CONTROL: a schema missing marks silently drops the marked text on sync", () => {
    // Without the marks registered, the sync catch deletes the offending
    // Y.XmlText — proving the guard above detects the real failure mode rather
    // than passing vacuously. (Pre-v3 this was phrased as "missing underline":
    // bare StarterKit didn't bundle it. v3 bundles underline and link, so the
    // missing marks here are superscript/subscript — the
    // mechanism is identical, and "under" still vanishes with the whole
    // XmlText, which is what the assertions below check.)
    const ydoc = markedDoc();
    const editor = mount([StarterKit.configure({ undoRedo: false })], ydoc);

    const html = editor.getHTML();
    // The underlined run's text is gone...
    expect(html).not.toContain("under");
    // ...and the blast radius is the WHOLE paragraph XmlText, not just the
    // offending run: the whole paragraph is one Y.XmlText, so
    // y-prosemirror's catch deletes all of it — even the StarterKit-known
    // "bold"/"italic" runs vanish. This is why the failure is silent
    // content loss, not a localized formatting drop.
    expect(html).not.toContain("bold");
  });
});
