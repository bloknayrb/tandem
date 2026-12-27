// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { isSameHeading, walkHeadings } from "../../src/client/utils/headings";

/**
 * A heading list is a snapshot. Before a jump opens the collapsed sections
 * around a stored position (which is saved), the outline and the command
 * palette ask whether that position still holds the heading they listed.
 */

const live: Editor[] = [];
afterEach(() => {
  for (const e of live.splice(0)) e.destroy();
});

function editorWith(content: string): Editor {
  const editor = new Editor({ extensions: buildSchemaExtensions(), content });
  live.push(editor);
  return editor;
}

const DOC = "<h1>One</h1><p>alpha</p><h2>Two</h2><p>beta</p><h1>Tri</h1><p>gamma</p>";

describe("isSameHeading", () => {
  it("is true for every entry of a list just built", () => {
    const editor = editorWith(DOC);
    const entries = walkHeadings(editor);
    expect(entries.map((e) => e.text)).toEqual(["One", "Two", "Tri"]);
    for (const entry of entries) expect(isSameHeading(editor.state.doc, entry)).toBe(true);
  });

  it("is false once the position holds a paragraph, or the middle of a node", () => {
    const editor = editorWith(DOC);
    const [one] = walkHeadings(editor);
    expect(isSameHeading(editor.state.doc, { ...one, pos: one.pos + 1 })).toBe(false);
    const paragraphPos = one.pos + editor.state.doc.nodeAt(one.pos)!.nodeSize;
    expect(isSameHeading(editor.state.doc, { ...one, pos: paragraphPos })).toBe(false);
  });

  it("is false when a DIFFERENT heading now starts at the stored position", () => {
    const before = editorWith(DOC);
    const stale = walkHeadings(before);
    // The first section is deleted, so "Tri" (same level, same length) now
    // starts where "One" did and "Two" has moved up.
    const after = editorWith("<h1>Tri</h1><p>gamma</p><h2>Two</h2><p>beta</p>");
    expect(after.state.doc.nodeAt(stale[0].pos)?.type.name).toBe("heading");
    expect(isSameHeading(after.state.doc, stale[0])).toBe(false);
    expect(isSameHeading(after.state.doc, { ...stale[0], text: "Tri" })).toBe(true);
  });

  it("is false when the level changed, even with the same text", () => {
    const before = editorWith("<h1>Same</h1><p>x</p>");
    const [entry] = walkHeadings(before);
    const after = editorWith("<h2>Same</h2><p>x</p>");
    expect(isSameHeading(after.state.doc, entry)).toBe(false);
  });

  it("is false, not a throw, for a position outside the document", () => {
    const editor = editorWith("<h1>One</h1>");
    const [one] = walkHeadings(editor);
    expect(isSameHeading(editor.state.doc, { ...one, pos: 9999 })).toBe(false);
    expect(isSameHeading(editor.state.doc, { ...one, pos: -1 })).toBe(false);
    expect(isSameHeading(editor.state.doc, { ...one, pos: editor.state.doc.content.size })).toBe(
      false,
    );
  });
});

// The helper is only as good as its use. Both places that jump to a listed
// heading open collapsed sections first, and each must ask before it does;
// the runtime half for the outline is tests/e2e/heading-collapse.spec.ts
// ("jumping from the outline…"), and the palette has none.
describe("every heading jump asks before it opens sections", () => {
  it.each([
    ["src/client/components/OutlinePanel.svelte", "isSameHeading(ed.state.doc, entry)"],
    ["src/client/components/CommandPalette.svelte", "isSameHeading(ed.state.doc, result)"],
  ])("%s", (rel, check) => {
    const source = readFileSync(join(process.cwd(), rel), "utf-8");
    const calls = source.match(/^.*expandSectionsAround\(.*$/gm) ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.trim().startsWith(`if (${check}) expandSectionsAround(ed.view, `)).toBe(true);
  });
});
