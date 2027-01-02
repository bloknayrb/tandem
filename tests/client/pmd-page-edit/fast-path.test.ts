// PR 4.6: steady typing's fast path (fast-path.ts) must leave every part of
// the state exactly as the full path would. A reference state is driven
// through the same transactions with the fast path off, on its own copy of
// the applied layout (so no memo the fast path seeds can reach it), and the
// two are compared after every transaction of a random edit sequence.
import { Editor } from "@tiptap/core";
import { splitBlock } from "@tiptap/pm/commands";
import { Fragment, type Node as PmNode, Slice } from "@tiptap/pm/model";
import { liftListItem, sinkListItem, splitListItem } from "@tiptap/pm/schema-list";
import { Plugin, PluginKey, Selection, type Transaction } from "@tiptap/pm/state";
import type { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { columnTail, samePairing } from "../../../src/client/editor/pmd-page-edit/fast-path";
import {
  type AppliedLayout,
  disturbersOf,
  modelsFor,
  pairedBlocks,
  topBlocks,
} from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import {
  type DocLeaf,
  docLeaves,
  leafDigest,
} from "../../../src/client/editor/pmd-page-edit/leaves";
import {
  type PageEditMeta,
  pmdPageEditKey,
  pmdPageEditPlugin,
} from "../../../src/client/editor/pmd-page-edit/plugin";
import { Spacers } from "../../../src/client/editor/pmd-page-edit/spacers";
import {
  applyTr,
  disturbersFor,
  EMPTY,
  type PageEditState,
} from "../../../src/client/editor/pmd-page-edit/state";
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
  "<p>another free line</p>",
  "<p>closing words now</p>",
].join("");
/** The block indexes the layout answers for (5 and 7 are left out: collapsed). */
const ANSWERED = [0, 1, 2, 3, 4, 6, 8];

/** Lists and a quote (plan L2b): the same text in and out of a list is two leaves. */
const LISTS = [
  "<p>alpha beta gamma</p>",
  "<ul><li><p>same words here</p></li><li><p>item two text</p>",
  "<ul><li><p>nested item words</p></li><li><p>left out nested</p></li></ul></li>",
  "<li><p>item three text</p></li></ul>",
  "<p>same words here</p>",
  "<blockquote><p>quoted line here</p><p>left out quoted</p></blockquote>",
  "<ol><li><p>first numbered item</p></li><li><p>second numbered item</p></li></ol>",
  "<p>closing words now</p>",
].join("");
/** Its leaf indexes answered (4 and 8, the ones saying so, left out). */
const LISTS_ANSWERED = [0, 1, 2, 3, 5, 6, 7, 9, 10, 11];

type Variant = { html: string; answered: readonly number[] };
const PLAIN: Variant = { html: HTML, answered: ANSWERED };
const NESTED: Variant = { html: LISTS, answered: LISTS_ANSWERED };

function answers(doc: PmNode, answered: readonly number[]): RunBlock[] {
  const leaves = topBlocks(doc);
  const texts = leaves.map((t) => {
    const x = textOfNode(t.node as unknown as PmNodeLike)!;
    return { ...x, digest: leafDigest(x.digest, t as DocLeaf) };
  });
  return answered.map((i) => {
    const t = texts[i];
    const same = answered.filter((j) => texts[j].digest === t.digest);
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
          page: i < 3 ? 0 : i < 6 ? 1 : 2,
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

/** `tr` with its layout meta's applied layout copied: the reference's own memo keys. */
function withOwnLayout(tr: Transaction, copies: WeakMap<AppliedLayout, AppliedLayout>) {
  const meta = tr.getMeta(pmdPageEditKey) as PageEditMeta | undefined;
  if (!meta || !("apply" in meta)) return tr;
  const a = meta.apply.applied;
  let own = copies.get(a);
  if (!own) copies.set(a, (own = { ...a }));
  const mine: PageEditMeta = { apply: { ...meta.apply, applied: own } };
  return Object.create(tr, {
    getMeta: { value: (k: unknown) => (k === pmdPageEditKey ? mine : tr.getMeta(k as string)) },
  }) as Transaction;
}

const refKey = new PluginKey<PageEditState>("pmdPageEditReference");

function setup(variant: Variant = PLAIN) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, content: variant.html, extensions: buildSchemaExtensions() });
  editors.push(e);
  e.registerPlugin(pmdPageEditPlugin({ zoom: () => null, onFail: () => {} }), (p, ps) => [
    p,
    ...ps,
  ]);
  const copies = new WeakMap<AppliedLayout, AppliedLayout>();
  const spacers = new Spacers();
  const stats = { fast: 0, all: 0 };
  e.registerPlugin(
    new Plugin<PageEditState>({
      key: refKey,
      state: {
        init: () => EMPTY,
        apply: (tr, old) => {
          const fastSt = pmdPageEditKey.getState(e.state);
          if (tr.docChanged && fastSt?.layout && !tr.getMeta(ySyncPluginKey)) {
            stats.all++;
            if (samePairing(tr, fastSt.layout.applied)) stats.fast++;
          }
          return applyTr(withOwnLayout(tr, copies), old, false, spacers, false);
        },
      },
    }),
  );
  const blocks = answers(e.state.doc, variant.answered);
  const meta: PageEditMeta = {
    apply: {
      applied: { key: "k", blocks, models: modelsFor(e.state.doc, blocks) },
      families: new Map(variant.answered.map((i) => [i, [`pmd-${"a".repeat(59)}`]])),
      underlay: null,
      blockPages: null,
      leafPaths: null,
    },
  };
  e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, meta));
  return { e, stats };
}

function described(set: DecorationSet): string[] {
  return set
    .find()
    .map((d: Decoration) => {
      const t = d as unknown as { type: { attrs?: object; side?: number } };
      return JSON.stringify([d.from, d.to, t.type.attrs ?? null, d.spec.pe ?? null, t.type.side]);
    })
    .sort();
}

const pairs = (doc: PmNode, a: AppliedLayout) =>
  pairedBlocks(doc, a).map((b) => [b.prefix, b.pos, b.nodeSize, b.ordinal]);

/** Both states, compared part by part. */
function compare(e: Editor, why: string) {
  const fast = pmdPageEditKey.getState(e.state)!;
  const ref = e.state.plugins
    .map((p) => p.getState(e.state))
    .find((s, i) => {
      return e.state.plugins[i].spec.key === refKey && s;
    }) as PageEditState;
  if (!fast.layout || !ref.layout) {
    expect(!!fast.layout, why).toBe(!!ref.layout);
    return;
  }
  const doc = e.state.doc;
  expect(pairs(doc, fast.layout.applied), why).toEqual(pairs(doc, ref.layout.applied));
  expect([...fast.flowing], why).toEqual([...ref.flowing]);
  expect(fast.collapsed, why).toEqual(ref.collapsed);
  expect([...fast.runs], why).toEqual([...ref.runs]);
  expect(fast.mapped, why).toBe(ref.mapped);
  expect(described(fast.decos), why).toEqual(described(ref.decos));
  const dirty = (s: PageEditState) => {
    const d = s.log.since(s.gen - 1);
    return d ? [...d].sort() : null;
  };
  expect(dirty(fast), why).toEqual(dirty(ref));
  expect(disturbersFor(fast, doc), why).toEqual(
    disturbersOf(doc, pairedBlocks(doc, ref.layout.applied), ref.collapsed),
  );
}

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

/** One random edit; most are typing, as a person's keys are. */
function step(e: Editor, rand: () => number, original: PmNode): string {
  const doc = e.state.doc;
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
  const at = pick(textPositions(doc));
  const top = topBlocks(doc);
  const kind = Math.floor(rand() * 22);
  const { tr } = e.state;
  const $a = doc.resolve(at);
  switch (kind) {
    case 0: {
      e.view.dispatch(tr.setSelection(Selection.near($a)));
      splitBlock(e.state, e.view.dispatch);
      return `enter at ${at}`;
    }
    case 1: {
      // Enter at a block's start or end.
      const b = pick(top);
      if (!b.node.isTextblock) return "skip";
      const p = rand() < 0.5 ? b.pos + 1 : b.pos + b.node.nodeSize - 1;
      e.view.dispatch(tr.setSelection(Selection.near(doc.resolve(p))));
      splitBlock(e.state, e.view.dispatch);
      return `enter at edge ${p}`;
    }
    case 2: {
      // Backspace at a block's start: a join.
      const b = pick(top.slice(1));
      if (!b?.node.isTextblock || !doc.childBefore(b.pos).node?.isTextblock) return "skip";
      e.view.dispatch(tr.delete(b.pos - 1, b.pos + 1));
      return `join at ${b.pos}`;
    }
    case 3: {
      const end = Math.min($a.end(), at + 1 + Math.floor(rand() * 4));
      if (end <= at) return "skip";
      e.view.dispatch(tr.delete(at, end));
      return `delete ${at}-${end}`;
    }
    case 4: {
      // A selection deleted across blocks.
      const to = pick(textPositions(doc).filter((p) => p > at));
      if (to === undefined) return "skip";
      e.view.dispatch(tr.delete(at, to));
      return `delete across ${at}-${to}`;
    }
    case 5: {
      const end = Math.min($a.end(), at + 3);
      if (end <= at) return "skip";
      e.view.dispatch(tr.addMark(at, end, e.schema.marks.bold.create()));
      return `bold ${at}-${end}`;
    }
    case 6: {
      const b = pick(top);
      e.view.dispatch(tr.setNodeAttribute(b.pos, "textAlign", "center"));
      return `attr ${b.pos}`;
    }
    case 7: {
      // A block put back as it was at apply time (an undo does this).
      const i = Math.floor(rand() * Math.min(top.length, original.childCount));
      const was = original.child(i);
      const b = top[i];
      if (!b.node.isTextblock || !was.isTextblock) return "skip";
      e.view.dispatch(tr.replaceWith(b.pos, b.pos + b.node.nodeSize, was));
      return `restore ${i}`;
    }
    case 8: {
      // A whole block deleted (a collapsed one included).
      const b = pick(top);
      if (top.length < 3) return "skip";
      e.view.dispatch(tr.delete(b.pos, b.pos + b.node.nodeSize));
      return `delete block ${b.pos}`;
    }
    case 9: {
      // A paste of two blocks, one a copy of the block it lands beside.
      const b = pick(top);
      const copy = b.node.copy(b.node.content);
      const other = original.child(Math.floor(rand() * original.childCount));
      e.view.dispatch(tr.insert(b.pos + b.node.nodeSize, Fragment.from([copy, other])));
      return `paste beside ${b.pos}`;
    }
    case 10: {
      // A drop: a block cut, then put back at the same place (two steps).
      const b = pick(top);
      const node = b.node;
      tr.delete(b.pos, b.pos + node.nodeSize);
      tr.insert(b.pos, node);
      e.view.dispatch(tr);
      return `drop in place ${b.pos}`;
    }
    case 11: {
      // A drop elsewhere.
      const b = pick(top);
      const to = pick(top);
      if (b === to) return "skip";
      const node = b.node;
      tr.delete(b.pos, b.pos + node.nodeSize);
      tr.insert(tr.mapping.map(to.pos), node);
      e.view.dispatch(tr);
      return `drop ${b.pos} at ${to.pos}`;
    }
    case 12: {
      // Two distant edits in one transaction.
      const p = textPositions(doc);
      const x = p[0];
      const y = p[p.length - 1];
      e.view.dispatch(tr.insertText("u", y).insertText("v", x));
      return `two edits ${x} ${y}`;
    }
    case 13: {
      // A paste of inline text over a range.
      const end = Math.min($a.end(), at + 2);
      e.view.dispatch(
        tr.replace(at, end, new Slice(Fragment.from(e.schema.text("pasted words")), 0, 0)),
      );
      return `paste text ${at}`;
    }
    case 14: {
      // A y-sync transaction: every node new, blocks reordered.
      const json = doc.toJSON();
      if (json.content.length > 2) json.content.push(json.content.splice(1, 1)[0]);
      const next = e.schema.nodeFromJSON(json);
      e.view.dispatch(
        tr.replaceWith(0, doc.content.size, next.content).setMeta(ySyncPluginKey, {}),
      );
      return "y-sync reorder";
    }
    case 16: {
      // Tab or Shift+Tab in a list (a leaf changes its containers).
      const item = e.schema.nodes.listItem;
      e.view.dispatch(tr.setSelection(Selection.near($a)));
      const cmd = rand() < 0.5 ? sinkListItem(item) : liftListItem(item);
      return cmd(e.state, e.view.dispatch) ? `tab at ${at}` : "skip";
    }
    case 17: {
      // Enter in a list item.
      e.view.dispatch(tr.setSelection(Selection.near($a)));
      return splitListItem(e.schema.nodes.listItem)(e.state, e.view.dispatch)
        ? `item enter at ${at}`
        : "skip";
    }
    case 15: {
      // Typing while composing: the mapped path, then its rebuild.
      e.view.dispatch(tr.insertText("c", at).setMeta("composition", 1));
      e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, { rebuild: true }));
      return `composed at ${at}`;
    }
    default: {
      e.view.dispatch(tr.insertText(pick(["x", " ", "Q", "é"]), at));
      return `type at ${at}`;
    }
  }
}

describe("the fast path", () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    it(`leaves the state as the full path does after every edit (seed ${seed})`, () => {
      const { e, stats } = setup();
      const original = e.state.doc;
      const rand = rng(seed);
      const log: string[] = [];
      compare(e, "applied");
      for (let k = 0; k < 80; k++) {
        log.push(step(e, rand, original));
        compare(e, log.join(" | "));
        if (!pmdPageEditKey.getState(e.state)?.layout) break;
      }
      // The sequence exercised the fast path, and not only it.
      expect(stats.fast).toBeGreaterThan(5);
      expect(stats.fast).toBeLessThan(stats.all);
    });
  }

  for (const seed of [21, 22, 23, 24, 25, 26, 27, 28]) {
    it(`does so in lists and quotes too (seed ${seed})`, () => {
      const { e, stats } = setup(NESTED);
      const original = e.state.doc;
      const rand = rng(seed);
      const log: string[] = [];
      compare(e, "applied");
      for (let k = 0; k < 80; k++) {
        log.push(step(e, rand, original));
        compare(e, log.join(" | "));
        if (!pmdPageEditKey.getState(e.state)?.layout) break;
      }
      expect(stats.fast).toBeGreaterThan(5);
      expect(stats.fast).toBeLessThan(stats.all);
    });
  }

  it("builds again a free paragraph after a list when a join changes its column (PR 3027 review 6, finding 1)", () => {
    const { e, stats } = setup({
      html: "<p>first para</p><p>second para</p><ul><li><p>an item</p></li></ul><p>free after</p>",
      answered: [0, 1, 2],
    });
    const leafAt = (i: number) => topBlocks(e.state.doc)[i].pos;
    // Both paragraphs flow once typed in.
    e.view.dispatch(e.state.tr.insertText("x", leafAt(0) + 2));
    e.view.dispatch(e.state.tr.insertText("y", leafAt(1) + 2));
    compare(e, "typed");
    // Backspace at the start of the second: joined into the first.
    e.view.dispatch(e.state.tr.join(leafAt(1)));
    compare(e, "joined");
    expect(stats).toEqual({ fast: 1, all: 3 }); // the join took the fast path
  });

  it("takes typing in one list item as that item alone", () => {
    const { e, stats } = setup(NESTED);
    // Leaf 3, a nested item: the first key unpairs it (the full path).
    const at = topBlocks(e.state.doc)[3].pos + 3;
    for (let k = 0; k < 4; k++) e.view.dispatch(e.state.tr.insertText("x", at + k));
    compare(e, "typed");
    expect(stats).toEqual({ fast: 3, all: 4 });
    const st = pmdPageEditKey.getState(e.state)!;
    const m = samePairing(e.state.tr.insertText("y", at), st.layout!.applied)!;
    expect([m.head, m.oldEnd, m.newEnd]).toEqual([3, 4, 4]);
  });

  it("takes steady typing in a block once it has unpaired", () => {
    const { e, stats } = setup();
    const at = topBlocks(e.state.doc)[6].pos + 3;
    for (let k = 0; k < 5; k++) e.view.dispatch(e.state.tr.insertText("x", at + k));
    compare(e, "typed");
    // The first key unpairs the block (the full path); the rest are steady.
    expect(stats).toEqual({ fast: 4, all: 5 });
  });

  it("refuses an edit to a block holding an answer digest", () => {
    const { e } = setup();
    const st = pmdPageEditKey.getState(e.state)!;
    const at = topBlocks(e.state.doc)[6].pos + 3;
    expect(samePairing(e.state.tr.insertText("x", at), st.layout!.applied)).toBeNull();
  });
});

describe("the free blocks after the middle whose column it may give (PR 3027 review 10, finding 5)", () => {
  it("are nested ones before the first drawn leaf, and top-level ones up to the next drawn top-level leaf", () => {
    const element = document.createElement("div");
    const e = new Editor({
      element,
      content:
        "<p>mid</p><ul><li><p>n1</p></li><li><p>d1</p></li><li><p>n2</p></li></ul>" +
        "<ul><li><p>n3</p></li></ul><p>t1</p><p>d2</p><p>t2</p>",
      extensions: buildSchemaExtensions(),
    });
    const leaves = docLeaves(e.state.doc);
    const pos = (t: string) => leaves.find((l) => l.node.textContent === t)?.pos as number;
    const drawn = new Set([pos("d1"), pos("d2")]);
    const m = { head: 0, oldEnd: 1, newEnd: 1, from: 0, oldTo: 0, delta: 0 };
    expect(columnTail(m, e.state.doc, (p) => drawn.has(p))).toEqual([pos("n1"), pos("t1")]);
    // Another list's item past the first drawn leaf is not even checked
    // (PR 3027 review 19, finding 1).
    const asked: number[] = [];
    columnTail(m, e.state.doc, (p) => (asked.push(p), drawn.has(p)));
    expect(asked).not.toContain(pos("n3"));
    e.destroy();
  });

  it("after a deletion, are judged by the next leaf's top-level block (PR 3027 review 15, finding 4)", () => {
    const element = document.createElement("div");
    const e = new Editor({
      element,
      content: "<ul><li><p>a0</p></li></ul><ul><li><p>d1</p></li><li><p>n2</p></li></ul>",
      extensions: buildSchemaExtensions(),
    });
    const leaves = docLeaves(e.state.doc);
    const pos = (t: string) => leaves.find((l) => l.node.textContent === t)?.pos as number;
    // A flowing leaf before "d1" deleted: the middle is empty in the new document.
    const m = { head: 1, oldEnd: 2, newEnd: 1, from: pos("d1"), oldTo: pos("d1"), delta: 0 };
    expect(columnTail(m, e.state.doc, (p) => p === pos("d1"))).toEqual([pos("n2")]);
    e.destroy();
  });
});
