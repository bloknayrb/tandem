/**
 * A new layout's pass keeps what it measured (PR 4.7, plan pr47 Rev 4 to 6):
 * a block keeps its lengths only on the same DOM with the same key, only the
 * changed pages are read again, and a kept block that reads off its record
 * (R7) is measured afresh, once. `runPass` is stubbed to record what it is
 * given and to hand back lengths for every block, as the real one does.
 */
import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Lengths,
  PassBlock,
  PassScope,
} from "../../../src/client/editor/pmd-page-edit/page-pass";

interface Call {
  prefixes: string[];
  known: string[];
  dirty: number[] | null;
  judged: boolean;
  rewrite: number[];
}
const calls: Call[] = [];
let staleOnce: string[] = [];

vi.mock("../../../src/client/editor/pmd-page-edit/page-pass", async (orig) => {
  const real = await orig<typeof import("../../../src/client/editor/pmd-page-edit/page-pass")>();
  return {
    ...real,
    runPass: (
      _view: unknown,
      blocks: readonly PassBlock[],
      _geo: unknown,
      _write: unknown,
      known: ReadonlyMap<string, Lengths>,
      _d: unknown,
      _s: unknown,
      scope: PassScope,
    ) => {
      calls.push({
        prefixes: blocks.map((b) => b.prefix),
        known: [...known.keys()].filter((p) => blocks.some((b) => b.prefix === p)),
        dirty: scope.dirty ? [...scope.dirty].sort((a, z) => a - z) : null,
        judged: scope.judgeKept !== undefined,
        rewrite: [...(scope.rewrite ?? [])],
      });
      const lengths = new Map(known);
      for (const b of blocks)
        if (!known.has(b.prefix))
          lengths.set(b.prefix, {
            prefix: b.prefix,
            runs: b.model.runs,
            families: b.families,
            gaps: new Map(),
            margins: new Map(),
            breaks: new Map(),
            page: b.model.lines[0].page,
            key: b.key,
            dom: b.desc?.state,
            wants: real.wantsOf(b.model),
          });
      const stale = scope.judgeKept !== undefined ? staleOnce : [];
      staleOnce = [];
      return { sheets: new Map(), worstStart: 0, worstBaseline: 0, lengths, stale };
    },
  };
});
vi.mock("../../../src/client/editor/pmd-page-edit/underlay", async (orig) => ({
  ...(await orig<object>()),
  UnderlayLayer: class {
    show() {}
    remove() {}
    scrollWindow() {
      return null;
    }
  },
  releaseUnderlay: () => {},
}));
vi.mock("../../../src/client/editor/pmd-page-edit/probes", () => ({ probeScale: () => 1 }));

import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { prefixOf } from "../../../src/client/editor/pmd-page-edit/block-ids";
import { modelsFor, topBlocks } from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import {
  type PageEditMeta,
  pmdPageEditKey,
  pmdPageEditPlugin,
} from "../../../src/client/editor/pmd-page-edit/plugin";
import type { Underlay } from "../../../src/client/editor/pmd-page-edit/underlay";
import { type PmNodeLike, type RunBlock, textOfNode } from "../../../src/client/utils/pmd-runs";

const editors: Editor[] = [];
beforeEach(() => {
  calls.length = 0;
  staleOnce = [];
});
afterEach(() => {
  for (const e of editors.splice(0)) if (!e.isDestroyed) e.destroy();
});

const tick = () => new Promise<void>((r) => queueMicrotask(r));

/** Block `i` of the editor's document as the worker answers it, on page `i` unless told. */
function answer(e: Editor, i: number, page = i): RunBlock {
  const t = textOfNode(topBlocks(e.state.doc)[i].node as unknown as PmNodeLike)!;
  const words: [number, number, number, number][] = [];
  for (const m of t.text.matchAll(/\S+/g))
    words.push([m.index, m[0].length, words.length * 50_000, 0]);
  return {
    ordinal: i,
    digest: t.digest,
    copies: 1,
    copy: 0,
    align: null,
    runs: [
      {
        page,
        // Lower on its page for each block: a block placed on the same page
        // as the one before must start below it (`reachable`).
        baseline: 20_000 + i * 30_000,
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
}

const images = {
  undrawnNear: () => new Set(),
  destroy: () => {},
  listen: () => {},
  drawn: () => true,
  count: 3,
  instance: 1,
};
const underlay = { width: 1, height: 1, gap: 0, images } as unknown as Underlay;

function layoutMeta(e: Editor, pageOf = (i: number) => i): PageEditMeta {
  const n = topBlocks(e.state.doc).length;
  const blocks = [...Array(n).keys()].map((i) => answer(e, i, pageOf(i)));
  return {
    apply: {
      applied: { key: `k${calls.length}`, blocks, models: modelsFor(e.state.doc, blocks) },
      families: new Map(blocks.map((b) => [b.ordinal, [`pmd-${"a".repeat(59)}`]])),
      underlay,
      blockPages: null,
      leafPaths: null,
    },
  };
}

async function setup() {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({
    element,
    content: "<p>one two</p><p>three four</p><p>five six</p>",
    extensions: buildSchemaExtensions(),
  });
  editors.push(e);
  const onFail = vi.fn();
  e.registerPlugin(pmdPageEditPlugin({ zoom: () => 1, onFail }), (p, ps) => [p, ...ps]);
  e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, layoutMeta(e)));
  await tick();
  expect(onFail).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);
  calls.length = 0;
  return { e, onFail };
}

const prefixes = (e: Editor) => {
  const applied = pmdPageEditKey.getState(e.state)!.layout!.applied;
  return applied.blocks.map((b) => prefixOf(applied, b.ordinal));
};

describe("a new layout's pass", () => {
  it("keeps untouched blocks' lengths and reads only the changed pages", async () => {
    const { e } = await setup();
    const before = prefixes(e);
    e.view.dispatch(e.state.tr.insertText("x", topBlocks(e.state.doc)[1].pos + 3));
    await tick();
    calls.length = 0;
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, layoutMeta(e)));
    await tick();
    const after = prefixes(e);
    expect(after[0]).toBe(before[0]);
    expect(after[2]).toBe(before[2]);
    expect(after[1]).not.toBe(before[1]);
    const last = calls.at(-1)!;
    expect(last.known.sort()).toEqual([before[0], before[2]].sort());
    // Page 1, the edited block's; page 0 too, where it flowed after page 0's
    // last line while unpaired. Never page 2.
    expect(last.dirty).toContain(1);
    expect(last.dirty).not.toContain(2);
    expect(last.judged).toBe(true);
  });

  it("measures afresh a block cut and pasted elsewhere, and keeps the others", async () => {
    const { e } = await setup();
    const before = prefixes(e);
    const first = topBlocks(e.state.doc)[0];
    const tr = e.state.tr.delete(first.pos, first.pos + first.node.nodeSize);
    tr.insert(tr.doc.content.size, first.node);
    e.view.dispatch(tr);
    await tick();
    calls.length = 0;
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, layoutMeta(e)));
    await tick();
    const after = prefixes(e);
    // Now "three four", "five six", "one two".
    expect(after[0]).toBe(before[1]);
    expect(after[1]).toBe(before[2]);
    expect(after[2]).not.toBe(before[0]);
    expect(calls.at(-1)!.known.sort()).toEqual([before[1], before[2]].sort());
  });

  it("judges a layout applied but never passed against the one it measured", async () => {
    const { e } = await setup();
    const before = prefixes(e);
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, layoutMeta(e)));
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, layoutMeta(e)));
    await tick();
    expect(calls).toHaveLength(1);
    expect(prefixes(e)).toEqual(before);
    expect(calls[0].known.sort()).toEqual([...before].sort());
  });

  it("measures a kept block that reads off its record afresh, once", async () => {
    const { e, onFail } = await setup();
    const before = prefixes(e);
    staleOnce = [before[2] as string];
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, layoutMeta(e)));
    await tick();
    expect(onFail).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    expect(calls[1].known).not.toContain(before[2]);
    expect(calls[1].known).toContain(before[0]);
    expect(calls[1].judged).toBe(true);
    expect(calls[1].dirty).toBeNull();
  });

  it("rebuilds the old page's sheet of a kept block measured afresh on an earlier page", async () => {
    // Review round 5 B1: the prefix is kept across layouts but its page is
    // not, and a later page's sheet wins over an earlier one.
    const { e, onFail } = await setup();
    const before = prefixes(e);
    staleOnce = [before[2] as string];
    e.view.dispatch(
      e.state.tr.setMeta(
        pmdPageEditKey,
        layoutMeta(e, (i) => Math.min(i, 1)),
      ),
    );
    await tick();
    expect(onFail).not.toHaveBeenCalled();
    expect(prefixes(e)[2]).toBe(before[2]);
    expect(calls).toHaveLength(2);
    expect(calls[0].rewrite).toEqual([]);
    // Its kept length was filed under page 2; it is now measured on page 1.
    expect(calls[1].rewrite).toContain(2);
    expect(calls[1].known).not.toContain(before[2]);
    // Cleared once the pass has rewritten them.
    calls.length = 0;
    e.view.dispatch(
      e.state.tr.setMeta(
        pmdPageEditKey,
        layoutMeta(e, (i) => Math.min(i, 1)),
      ),
    );
    await tick();
    expect(calls.at(-1)!.rewrite).toEqual([]);
  });

  it("keeps the old prefixes when one transaction is applied to two states", async () => {
    const { e } = await setup();
    const tr = e.state.tr.setMeta(pmdPageEditKey, layoutMeta(e));
    const a = e.state.apply(tr);
    const b = e.state.apply(tr);
    const pa = pmdPageEditKey.getState(a)!.layout!.applied;
    const pb = pmdPageEditKey.getState(b)!.layout!.applied;
    // Both keep the old prefixes (the same blocks at the same starts).
    expect(pa.blocks.map((x) => prefixOf(pa, x.ordinal))).toEqual(prefixes(e));
    expect(pb.blocks.map((x) => prefixOf(pb, x.ordinal))).toEqual(prefixes(e));
  });
});
