import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { blockRemap } from "../../../src/client/editor/pmd-page-edit/block-remap";

const editors: Editor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  shared = null;
});
let shared: Editor | null = null;
// One schema for both documents: nodes of two schemas are never equal.
function doc(html: string) {
  if (!shared) {
    shared = new Editor({ extensions: buildSchemaExtensions() });
    editors.push(shared);
  }
  shared.commands.setContent(html);
  return shared.state.doc;
}
const starts = (d: ReturnType<typeof doc>) => {
  const out: number[] = [];
  d.forEach((_, pos) => out.push(pos));
  return out;
};

describe("blockRemap", () => {
  it("maps unchanged blocks around a changed one, and the changed one in place", () => {
    const a = doc("<p>a</p><p>bb</p><p>c</p>");
    const b = doc("<p>a</p><p>bbbb</p><p>c</p>");
    const [p0, p1, p2] = starts(a);
    const [q0, , q2] = starts(b);
    const m = blockRemap(a, b);
    expect([m(p0), m(p1), m(p2)]).toEqual([q0, starts(b)[1], q2]);
  });

  it("follows a block inserted or removed in between, in order", () => {
    const a = doc("<p>a</p><p>x</p><p>b</p><p>c</p>");
    const b = doc("<p>a</p><p>new</p><p>b</p><p>y</p><p>c</p>");
    const pa = starts(a);
    const pb = starts(b);
    const m = blockRemap(a, b);
    // Two new blocks against one removed: the removed one is gone.
    expect(pa.map(m)).toEqual([pb[0], null, pb[2], pb[4]]);
  });
});
