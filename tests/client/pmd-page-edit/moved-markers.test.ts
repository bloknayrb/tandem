/**
 * Option C (lists-and-quotes plan L2b): the markers of the items a new item
 * moves are papered over until the page catches up; the items above keep theirs.
 */
import { getSchema } from "@tiptap/core";
import { DOMParser, type Node as PmNode } from "@tiptap/pm/model";
import { sinkListItem, splitListItem } from "@tiptap/pm/schema-list";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { prefixOf } from "../../../src/client/editor/pmd-page-edit/block-ids";
import {
  type AppliedLayout,
  modelsFor,
} from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import { docLeaves, leafDigest } from "../../../src/client/editor/pmd-page-edit/leaves";
import {
  COVER_PAD,
  flowingBefore,
  movedMarkers,
} from "../../../src/client/editor/pmd-page-edit/moved-markers";
import { type PmNodeLike, type RunBlock, textOfNode } from "../../../src/client/utils/pmd-runs";

const schema = getSchema(buildSchemaExtensions());
const parse = (html: string): PmNode => {
  const el = document.createElement("div");
  el.innerHTML = html;
  return DOMParser.fromSchema(schema).parse(el);
};

/** Every leaf answered, on `pages[k]` (page 0 by default), a list item's with a marker box at its line. */
function layout(d: PmNode, pages: number[] = []): AppliedLayout {
  const blocks: RunBlock[] = docLeaves(d).map((l, k) => {
    const t = textOfNode(l.node as unknown as PmNodeLike)!;
    const words: [number, number, number, number][] = [];
    for (const m of t.text.matchAll(/\S+/g))
      words.push([m.index, m[0].length, 90_000 + words.length * 50_000, 0]);
    const baseline = 20_000 * (k + 1);
    const page = pages[k] ?? 0;
    const item = l.context.at(-1) === "listItem";
    return {
      ordinal: k,
      digest: leafDigest(t.digest, l),
      copies: 1,
      copy: 0,
      align: null,
      runs: [
        {
          page,
          baseline,
          face: 0,
          size: 11_000,
          colour: "000000",
          features: [],
          lang: null,
          right: null,
          words,
        },
      ],
      ...(item ? { markers: [[page, 72_000, 90_000, baseline - 11_000, baseline + 4_000]] } : {}),
    } as RunBlock;
  });
  return { key: "k", blocks, models: modelsFor(d, blocks) };
}

/** Enter at the end of the leaf holding `text`, as the editor's command does it. */
function enterAfter(d: PmNode, text: string): Transaction {
  let at = -1;
  d.descendants((n, p) => {
    if (at < 0 && n.isText && n.text === text) at = p + text.length;
  });
  const state = EditorState.create({ doc: d, selection: TextSelection.create(d, at) });
  let out: Transaction | null = null;
  splitListItem(schema.nodes.listItem)(state, (tr) => (out = tr));
  return out as unknown as Transaction;
}

const PX = 96 / 72 / 1000;

describe("the markers a new item moves", () => {
  it("include the item an indent moved, which is paired no longer", () => {
    const d = parse("<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>");
    const a = layout(d);
    let at = -1;
    d.descendants((n, p) => {
      if (at < 0 && n.isText && n.text === "two") at = p + 1;
    });
    const state = EditorState.create({ doc: d, selection: TextSelection.create(d, at) });
    let tr: Transaction | null = null;
    sinkListItem(schema.nodes.listItem)(state, (t) => (tr = t));
    expect(tr).not.toBeNull();
    const covers = movedMarkers(tr as unknown as Transaction, a);
    // Item two's own marker (leaf 1) and three's (leaf 2).
    expect(covers.map((c) => Math.round((c.top + COVER_PAD) / PX))).toEqual([
      40_000 - 11_000,
      60_000 - 11_000,
    ]);
  });

  it("are the items' below it on its page, a later list's too, not the one it follows", () => {
    const d = parse(
      "<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>" +
        "<p>between</p><ol><li><p>other</p></li></ol><ol><li><p>next page</p></li></ol>",
    );
    const a = layout(d, [0, 0, 0, 0, 0, 1]);
    const covers = movedMarkers(enterAfter(d, "one"), a);
    // Items two, three and "other" (leaves 1, 2 and 4), at their marker boxes
    // in CSS px; not "next page", whose page's lines do not move.
    expect(covers.map((c) => Math.round((c.top + COVER_PAD) / PX))).toEqual([
      40_000 - 11_000,
      60_000 - 11_000,
      100_000 - 11_000,
    ]);
    for (const c of covers) {
      expect(c.page).toBe(0);
      expect(c.left).toBeCloseTo(72_000 * PX - COVER_PAD, 6);
      expect(c.width).toBeCloseTo(18_000 * PX + 2 * COVER_PAD, 6);
      expect(c.height).toBeCloseTo(15_000 * PX + 2 * COVER_PAD, 6);
    }
  });

  it("are none on a later page than the edit's, whose lines do not move (PR 3027 review 9, finding 2)", () => {
    const d = parse(
      "<ul><li><p>one</p></li><li><p>two</p></li></ul><ol><li><p>other</p></li></ol>",
    );
    // Enter in "two", the last item on page 0; the next item is on page 1.
    expect(movedMarkers(enterAfter(d, "two"), layout(d, [0, 0, 1]))).toEqual([]);
    // On the edit's page they are covered, as before.
    expect(movedMarkers(enterAfter(d, "two"), layout(d, [0, 0, 0]))).toHaveLength(1);
    // An edit in a leaf that is not paired ("two" typed in since) can be on
    // any page: no bound (review 10, finding 2).
    const typed = parse(
      "<ul><li><p>one</p></li><li><p>twoX</p></li></ul><ol><li><p>other</p></li></ol>",
    );
    expect(movedMarkers(enterAfter(typed, "twoX"), layout(d, [0, 0, 2]))).toHaveLength(1);
  });

  it("are covered after a remote or undone edit in the first leaf of a page (PR 3027 review 13, finding 1)", () => {
    const d = parse("<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>");
    // Enter inside "two", the first leaf on page 1, from y-sync: the first
    // change starts where "one" (page 0) ends.
    let at = -1;
    d.descendants((n, p) => {
      if (at < 0 && n.isText && n.text === "two") at = p + 2;
    });
    const state = EditorState.create({ doc: d, selection: TextSelection.create(d, at) });
    let tr: Transaction | null = null;
    splitListItem(schema.nodes.listItem)(state, (t) => (tr = t));
    const remote = (tr as unknown as Transaction).setMeta(ySyncPluginKey, {});
    const covers = movedMarkers(remote, layout(d, [0, 1, 1]));
    expect(covers.length).toBeGreaterThan(0);
    for (const c of covers) expect(c.page).toBe(1);
  });

  it("cover only the ticked item's marker, the edit local or from y-sync (merge review of PR 3027)", () => {
    const task = (checked: boolean[]) =>
      schema.node("doc", null, [
        schema.node(
          "bulletList",
          null,
          ["one", "two", "three"].map((t, i) =>
            schema.node("listItem", { checked: checked[i] }, [
              schema.node("paragraph", null, [schema.text(t)]),
            ]),
          ),
        ),
      ]);
    const before = task([false, false, false]);
    const a = layout(before);
    let item = -1;
    before.descendants((n, p) => {
      if (n.type.name === "listItem" && n.textContent === "two") item = p;
    });
    const state = EditorState.create({ doc: before });
    // As the checkbox click does (list-item-checkbox.ts): the item's markup replaced.
    const local = state.tr.setNodeMarkup(item, undefined, {
      ...before.nodeAt(item)!.attrs,
      checked: true,
    });
    expect(movedMarkers(local, a)).toHaveLength(1);
    // A collaborator's tick, or an undone one: y-sync replaces the whole document.
    const after = task([false, true, false]);
    const remote = state.tr
      .replaceWith(0, before.content.size, after.content)
      .setMeta(ySyncPluginKey, {});
    expect(movedMarkers(remote, a)).toHaveLength(1);
  });

  it("cover the items below a paragraph made a heading, which changes height (merge review of PR 3027)", () => {
    const d = parse("<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>");
    let para = -1;
    d.descendants((n, p) => {
      if (para < 0 && n.type.name === "paragraph") para = p;
    });
    const tr = EditorState.create({ doc: d }).tr.setBlockType(
      para + 1,
      para + 1,
      schema.nodes.heading,
      { level: 2 },
    );
    expect(movedMarkers(tr, layout(d)).length).toBeGreaterThan(1);
  });

  it("are none on a later page than a flowing leaf's edit (PR 3027 review 14, finding 2)", () => {
    const d = parse(
      "<ul><li><p>one</p></li><li><p>two</p></li></ul><ol><li><p>other</p></li></ol>",
    );
    const a = layout(d, [0, 0, 1]);
    // "two" was typed in since the layout, so it flows; Enter at its end.
    const typed = parse(
      "<ul><li><p>one</p></li><li><p>twoX</p></li></ul><ol><li><p>other</p></li></ol>",
    );
    const tr = enterAfter(typed, "twoX");
    let at = -1;
    tr.doc.descendants((n, p) => {
      if (at < 0 && n.isText && n.text === "twoX") at = p - 1;
    });
    expect(movedMarkers(tr, a)).toHaveLength(1); // unknown: no bound
    const flowing = new Map([[prefixOf(a, 1) as string, at]]);
    expect(movedMarkers(tr, a, flowing)).toEqual([]);
  });

  it("read flowing places back through appended transactions (PR 3027 review 15, finding 3)", () => {
    const d = parse("<p>one</p><p>two</p>");
    const state = EditorState.create({ doc: d });
    const appended = state.tr.insertText("xyz", 1);
    const flowing = new Map<string, number | null>([
      ["a", 5 + 3],
      ["b", null],
    ]);
    expect([...flowingBefore(flowing, [appended])]).toEqual([
      ["a", 5],
      ["b", null],
    ]);
    expect(flowingBefore(flowing, [state.tr])).toBe(flowing);
  });

  it("include a flowing item's, which is paired no longer (PR 3027 review 9, finding 3)", () => {
    const three = "<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>";
    const a = layout(parse(three));
    // "three" was typed in since the layout, so it flows.
    const d = parse(three.replace("three", "threeX"));
    const tr = enterAfter(d, "one");
    let at = -1;
    tr.doc.descendants((n, p) => {
      if (at < 0 && n.isText && n.text === "threeX") at = p - 1;
    });
    const tops = (covers: ReturnType<typeof movedMarkers>) =>
      covers.map((c) => Math.round((c.top + COVER_PAD) / PX));
    expect(tops(movedMarkers(tr, a))).toEqual([40_000 - 11_000]);
    const flowing = new Map([[prefixOf(a, 2) as string, at]]);
    expect(tops(movedMarkers(tr, a, flowing))).toEqual([40_000 - 11_000, 60_000 - 11_000]);
  });

  it("are none when the new item is the list's last, and skip a box of the wrong shape", () => {
    const d = parse("<ul><li><p>one</p></li><li><p>two</p></li></ul>");
    const a = layout(d);
    expect(movedMarkers(enterAfter(d, "two"), a)).toEqual([]);
    const bad: AppliedLayout = {
      ...a,
      blocks: a.blocks.map((b) => ({
        ...b,
        markers: [[0, 5, 5, 1, 2] as [number, number, number, number, number]],
      })),
    };
    expect(movedMarkers(enterAfter(d, "one"), bad)).toEqual([]);
  });
});
