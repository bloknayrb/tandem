// PR 4.5: a keystroke builds again only the decorations of the blocks it can
// have changed, and maps the rest. After every edit of a random sequence the
// set must equal a full build from the same state.
import { Editor } from "@tiptap/core";
import { splitBlock } from "@tiptap/pm/commands";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import type { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { touchedRanges } from "../../../src/client/editor/pmd-page-edit/changed-blocks";
import {
  layoutSpecs,
  modelsFor,
  toDecorationSet,
  topBlocks,
} from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import {
  type PageEditMeta,
  pmdPageEditKey,
  pmdPageEditPlugin,
} from "../../../src/client/editor/pmd-page-edit/plugin";
import { type PmNodeLike, type RunBlock, textOfNode } from "../../../src/client/utils/pmd-runs";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

const HTML = [
  "<p>alpha beta gamma</p>",
  "<p>same words here</p>",
  "<h2>a heading line</h2>",
  "<p>same words here</p>",
  "<p>one <strong>bold</strong> word</p>",
  "<p>left out of the answer</p>",
  "<p>last block of text</p>",
].join("");
/** The block indexes the layout answers for (5 is left out: collapsed). */
const ANSWERED = [0, 1, 2, 3, 4, 6];

function answers(doc: PmNode, answered: readonly number[] = ANSWERED): RunBlock[] {
  const top = topBlocks(doc);
  const texts = top.map((t) => textOfNode(t.node as unknown as PmNodeLike));
  return answered.flatMap((i) => {
    const t = texts[i];
    if (!t) return [];
    const same = answered.filter((j) => texts[j]?.digest === t.digest);
    const words: [number, number, number, number][] = [];
    for (const m of t.text.matchAll(/\S+/g))
      words.push([m.index, m[0].length, words.length * 50_000, 0]);
    return {
      ordinal: i,
      digest: t.digest,
      copies: same.length,
      copy: same.indexOf(i),
      align: null,
      runs: [
        {
          page: i < 3 ? 0 : 1,
          baseline: 20_000 * (i + 1),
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
}

/** A fresh layout of the editor's current document (as the worker's next answer is). */
function relayout(e: Editor): void {
  // Every block but the sixth, which stays out (collapsed), as at setup.
  const n = topBlocks(e.state.doc).length;
  const blocks = answers(
    e.state.doc,
    [...Array(n).keys()].filter((i) => i !== 5),
  );
  const meta: PageEditMeta = {
    apply: {
      applied: { key: `k${Math.random()}`, blocks, models: modelsFor(e.state.doc, blocks) },
      families: new Map(blocks.map((b) => [b.ordinal, [`pmd-${"a".repeat(59)}`]])),
      underlay: null,
      blockPages: null,
      leafPaths: null,
    },
  };
  e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, meta));
}

function setup() {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, content: HTML, extensions: buildSchemaExtensions() });
  editors.push(e);
  e.registerPlugin(pmdPageEditPlugin({ zoom: () => null, onFail: () => {} }), (p, ps) => [
    p,
    ...ps,
  ]);
  const blocks = answers(e.state.doc);
  const meta: PageEditMeta = {
    apply: {
      applied: { key: "k", blocks, models: modelsFor(e.state.doc, blocks) },
      families: new Map(ANSWERED.map((i) => [i, [`pmd-${"a".repeat(59)}`]])),
      underlay: null,
      blockPages: null,
      leafPaths: null,
    },
  };
  e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, meta));
  return e;
}

function described(set: DecorationSet): string[] {
  return set
    .find()
    .map((d: Decoration) => {
      const t = d as unknown as { type: { attrs?: object; side?: number } };
      return JSON.stringify([d.from, d.to, t.type.attrs ?? null, d.spec.key ?? null, t.type.side]);
    })
    .sort();
}

function fullBuild(e: Editor): string[] {
  const st = pmdPageEditKey.getState(e.state)!;
  const doc = e.state.doc;
  return described(
    toDecorationSet(doc, layoutSpecs(doc, st.layout!.applied, st.flowing, st.collapsed, st.runs)),
  );
}

/** A small seeded generator, so a failure can be replayed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function textPositions(doc: PmNode): number[] {
  const out: number[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) for (let i = 0; i <= node.content.size; i++) out.push(pos + 1 + i);
  });
  return out;
}

function step(e: Editor, rand: () => number, original: PmNode): string {
  const doc = e.state.doc;
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
  const at = pick(textPositions(doc));
  const top = topBlocks(doc);
  const kind = Math.floor(rand() * 8);
  const { tr } = e.state;
  switch (kind) {
    case 0:
      e.view.dispatch(tr.insertText(pick(["x", " ", "Q"]), at));
      return `type at ${at}`;
    case 1: {
      e.view.dispatch(tr.setSelection(Selection.near(doc.resolve(at))));
      splitBlock(e.state, e.view.dispatch);
      return `enter at ${at}`;
    }
    case 2: {
      const b = pick(top.slice(1));
      if (!b.node.isTextblock) return "skip";
      const prev = doc.childBefore(b.pos).node;
      if (!prev?.isTextblock) return "skip";
      e.view.dispatch(tr.delete(b.pos - 1, b.pos + 1));
      return `join at ${b.pos}`;
    }
    case 3: {
      const $a = doc.resolve(at);
      const end = Math.min($a.end(), at + 1 + Math.floor(rand() * 4));
      if (end <= at) return "skip";
      e.view.dispatch(tr.delete(at, end));
      return `delete ${at}-${end}`;
    }
    case 4: {
      const $a = doc.resolve(at);
      const end = Math.min($a.end(), at + 3);
      if (end <= at) return "skip";
      e.view.dispatch(tr.addMark(at, end, e.schema.marks.bold.create()));
      return `bold ${at}-${end}`;
    }
    case 5: {
      // Put one block back as it was at apply time, so it pairs again (as an undo does).
      const i = Math.floor(rand() * Math.min(top.length, original.childCount));
      const was = original.child(i);
      const b = top[i];
      if (!b.node.isTextblock || !was.isTextblock) return "skip";
      e.view.dispatch(tr.replaceWith(b.pos, b.pos + b.node.nodeSize, was));
      return `restore ${i}`;
    }
    case 6: {
      // A y-sync transaction: every node new, one block's text changed.
      const i = Math.floor(rand() * top.length);
      const json = doc.toJSON();
      const block = json.content[i];
      if (block.content?.[0]?.type === "text") block.content[0].text += "y";
      const next = e.schema.nodeFromJSON(json);
      e.view.dispatch(
        tr.replaceWith(0, doc.content.size, next.content).setMeta(ySyncPluginKey, {}),
      );
      return `y-sync ${i}`;
    }
    default: {
      const b = pick(top);
      e.view.dispatch(tr.setNodeAttribute(b.pos, "textAlign", "center"));
      return `attr ${b.pos}`;
    }
  }
}

describe("incremental decorations", () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`equal a full build after every edit (seed ${seed})`, () => {
      const e = setup();
      const original = e.state.doc;
      const rand = rng(seed);
      const log: string[] = [];
      for (let k = 0; k < 60; k++) {
        log.push(step(e, rand, original));
        const st = pmdPageEditKey.getState(e.state)!;
        if (!st.layout) break;
        expect(described(st.decos), log.join(" | ")).toEqual(fullBuild(e));
      }
    });
  }

  for (const seed of [11, 12, 13, 14]) {
    it(`after a new layout, equal a full build, and keep the prefixes of unchanged blocks (seed ${seed})`, () => {
      const e = setup();
      const original = e.state.doc;
      const rand = rng(seed);
      const log: string[] = [];
      for (let k = 0; k < 40; k++) {
        log.push(step(e, rand, original));
        if (!pmdPageEditKey.getState(e.state)?.layout) break;
        if (k % 5 !== 4) continue;
        const was = pmdPageEditKey.getState(e.state)!;
        relayout(e);
        log.push("relayout");
        const st = pmdPageEditKey.getState(e.state)!;
        if (!st.layout) break;
        expect(described(st.decos), log.join(" | ")).toEqual(fullBuild(e));
        expect(st.relaid?.from, log.join(" | ")).toBe(was.layout!.applied);
      }
    });
  }

  it("keeps an untouched block's prefix across a new layout", () => {
    const e = setup();
    const prefixes = () =>
      new Set(
        pmdPageEditKey
          .getState(e.state)!
          .decos.find()
          .flatMap((d) =>
            String(
              (d as unknown as { type: { attrs?: { class?: string } } }).type.attrs?.class ?? "",
            ).split(" "),
          )
          .filter((c) => /^pmd-pe-x\d+$/.test(c.split("-").slice(0, 3).join("-")))
          .map((c) => c.split("-").slice(0, 3).join("-")),
      );
    const before = prefixes();
    relayout(e);
    expect(prefixes()).toEqual(before);
    expect(before.size).toBeGreaterThan(0);
  });

  it("builds only the edited block's decorations for a keystroke", () => {
    const e = setup();
    const before = pmdPageEditKey.getState(e.state)!.decos.find();
    const at = topBlocks(e.state.doc)[6].pos + 3;
    e.view.dispatch(e.state.tr.insertText("x", at));
    const after = pmdPageEditKey.getState(e.state)!.decos.find();
    const end = topBlocks(e.state.doc)[6].pos;
    // Every decoration before the edited block keeps its own type object (a
    // mapped decoration does; a built one has a new one), the edited block's do not.
    const typeOf = (d: Decoration) => (d as unknown as { type: object }).type;
    const kept = new Set(after.map(typeOf));
    const earlier = before.filter((d) => d.to <= end);
    expect(earlier.length).toBeGreaterThan(5);
    for (const d of earlier) expect(kept.has(typeOf(d))).toBe(true);
    const edited = before.filter((d) => d.from > end);
    expect(edited.some((d) => !kept.has(typeOf(d)))).toBe(true);
  });

  it("counts a mark step, whose map is empty, as touching its own range", () => {
    const e = setup();
    const at = topBlocks(e.state.doc)[6].pos + 2;
    const tr = e.state.tr.addMark(at, at + 3, e.schema.marks.bold.create()).insertText("z", 1);
    expect(touchedRanges(tr.mapping, tr.steps)).toEqual([
      [at + 1, at + 4],
      [1, 2],
    ]);
  });

  it("past many steps, one span covers every touched position, built in one pass", () => {
    const e = setup();
    const blocks = topBlocks(e.state.doc);
    const lo = blocks[1].pos + 1;
    const hi = blocks[6].pos + 2;
    const tr = e.state.tr.insertText("a", lo);
    for (let i = 0; i < 70; i++) tr.insertText("b", hi + 1 + i);
    const [only, ...rest] = touchedRanges(tr.mapping, tr.steps);
    expect(rest).toEqual([]);
    expect(only[0]).toBeLessThanOrEqual(lo);
    expect(only[1]).toBeGreaterThanOrEqual(hi + 1 + 70);
  });
});
