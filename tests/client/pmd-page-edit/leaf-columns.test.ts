/**
 * The column a new list item takes (lists-and-quotes plan L2b, item 10 and
 * Rev 3): the drawn leaf's before it, unless a drawn leaf in the same
 * containers comes earlier in the same list and on the same page.
 */
import { getSchema } from "@tiptap/core";
import { DOMParser, type Node as PmNode } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { prefixOf } from "../../../src/client/editor/pmd-page-edit/block-ids";
import { blockKeys } from "../../../src/client/editor/pmd-page-edit/changed-blocks";
import { PE_FREE } from "../../../src/client/editor/pmd-page-edit/decoration-specs";
import {
  type AppliedLayout,
  layoutSpecs,
  modelsFor,
  pairedBlocks,
} from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import { docLeaves, leafDigest } from "../../../src/client/editor/pmd-page-edit/leaves";
import { type PmNodeLike, type RunBlock, textOfNode } from "../../../src/client/utils/pmd-runs";

const schema = getSchema(buildSchemaExtensions());
/** `html` parsed by the editor's own rules. */
const doc = (html: string): PmNode => {
  const el = document.createElement("div");
  el.innerHTML = html;
  return DOMParser.fromSchema(schema).parse(el);
};

/** A layout answering the leaves at `answered`, each on `pages[i]` (page 0 by default). */
function layout(d: PmNode, answered: number[], pages: number[] = []): AppliedLayout {
  const leaves = docLeaves(d);
  const blocks: RunBlock[] = answered.map((i, k) => {
    const t = textOfNode(leaves[i].node as unknown as PmNodeLike)!;
    const words: [number, number, number, number][] = [];
    for (const m of t.text.matchAll(/\S+/g))
      words.push([m.index, m[0].length, (words.length + 1) * 50_000, 0]);
    return {
      ordinal: k,
      digest: leafDigest(t.digest, leaves[i]),
      copies: 1,
      copy: 0,
      align: null,
      runs: [
        {
          page: pages[k] ?? 0,
          baseline: 20_000 * (k + 1),
          face: 0,
          size: 11_000,
          colour: "000000",
          features: [],
          lang: null,
          right: null,
          words,
        },
      ],
    };
  });
  return { key: "k", blocks, models: modelsFor(d, blocks) };
}

/** The column class a free leaf at `i` takes, or null. */
function columnOfFree(d: PmNode, a: AppliedLayout, i: number): string | null {
  const pos = docLeaves(d)[i].pos;
  const spec = layoutSpecs(d, a, new Map()).find(
    (s) => s.type === "node" && s.from === pos && s.classes.includes(PE_FREE),
  );
  const c = spec?.type === "node" ? spec.classes.find((k) => k.endsWith("-c")) : undefined;
  return c ?? null;
}

const HTML = "<ul><li><p>outer one</p><ul><li><p>inner one</p></li></ul></li><li><p></p></li></ul>";

describe("a new item's column", () => {
  it("is its own level's item's, after a deeper item in the same list", () => {
    const d = doc(HTML);
    const a = layout(d, [0, 1]);
    const [outer, inner] = pairedBlocks(d, a);
    expect(docLeaves(d).map((l) => l.context.length)).toEqual([2, 4, 2]);
    expect(columnOfFree(d, a, 2)).toBe(`${outer.prefix}-c`);
    expect(inner.prefix).not.toBe(outer.prefix);
  });

  it("is the drawn leaf's before it when its level's item is on another page", () => {
    const d = doc(HTML);
    const a = layout(d, [0, 1], [0, 1]);
    const [, inner] = pairedBlocks(d, a);
    expect(columnOfFree(d, a, 2)).toBe(`${inner.prefix}-c`);
  });

  it("is the drawn leaf's before it when its level's item is in another list", () => {
    const d = doc("<ul><li><p>first list</p></li></ul><p>between</p><ul><li><p></p></li></ul>");
    const a = layout(d, [0, 1]);
    const [, between] = pairedBlocks(d, a);
    expect(columnOfFree(d, a, 2)).toBe(`${between.prefix}-c`);
  });

  it("takes the face only from the leaf it takes the column from (PR 3027 review 1, finding 6)", () => {
    const d = doc(
      "<ul><li><p>outer</p><h3>a heading</h3><ul><li><p>inner one</p></li></ul></li><li><p>typed</p></li></ul>",
    );
    const a = layout(d, [0, 1, 2]);
    const [, heading] = pairedBlocks(d, a);
    const pos = docLeaves(d)[3].pos;
    const spec = layoutSpecs(d, a, new Map()).find((s) => s.type === "node" && s.from === pos);
    const classes = spec?.type === "node" ? spec.classes : [];
    // Its column is the heading's, of another kind: so not its face.
    expect(classes).toContain(`${heading.prefix}-c`);
    expect(classes.some((k) => k.endsWith("-t"))).toBe(false);
  });

  it("is the last top-level leaf's for a paragraph after a list, never an item's (PR 3027 review 5, finding 2)", () => {
    const d = doc("<p>before</p><ul><li><p>an item</p></li></ul><p></p>");
    const a = layout(d, [0, 1]);
    const [before] = pairedBlocks(d, a);
    expect(columnOfFree(d, a, 2)).toBe(`${before.prefix}-c`);
    // No top-level leaf drawn before it: the body's column (no class).
    const lone = doc("<ul><li><p>an item</p></li></ul><p></p>");
    expect(columnOfFree(lone, layout(lone, [0]), 1)).toBeNull();
    // That leaf pages back, the list ending on a later page: the body's
    // column, not a column from pages before (PR 3027 review 15, finding 2).
    expect(columnOfFree(d, layout(d, [0, 1], [0, 4]), 2)).toBeNull();
  });

  it("is not in a flowing leaf's key, whose decorations never read it (PR 3027 review 17, finding 4)", () => {
    const a = layout(doc("<p>one</p><p>two</p><p>three</p>"), [0, 1, 2]);
    const d = doc("<p>one</p><p>twoX</p><p>three</p><p></p>");
    const leaves = docLeaves(d);
    const flowing = new Map([[prefixOf(a, 1) as string, leaves[1].pos]]);
    const keys = blockKeys(d, pairedBlocks(d, a), flowing, [], a);
    expect(keys.get(leaves[1].pos)?.key).not.toMatch(/(^|;)r/);
    // A free leaf's still is.
    expect(keys.get(leaves[3].pos)?.key).toMatch(/(^|;)r/);
  });
});
