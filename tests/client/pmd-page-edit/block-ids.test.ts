/**
 * Block prefixes across layouts (PR 4.7, `block-ids.ts`): a block keeps its
 * prefix when the previous layout paired a block with the same x key at the
 * same start; anything else takes a number never given before. And the pages
 * a pass after a new layout reads (`relaidPages`).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assignIds,
  nextIdNumber,
  xKey,
} from "../../../src/client/editor/pmd-page-edit/block-ids.js";
import {
  type Lengths,
  relaidPages,
  wantsOf,
} from "../../../src/client/editor/pmd-page-edit/page-pass.js";
import { blockModel, type ModelBlock, type WireRun } from "../../../src/shared/pmd/page-model.js";

const wire = (page: number, baseline: number, words: [number, number, number][]): WireRun => ({
  page,
  baseline,
  face: 0,
  size: 10_500,
  colour: "000000",
  features: [],
  lang: null,
  words: words.map(([o, l, x]) => [o, l, x, 0]),
});

const model = (page = 0, baseline = 10_000, x = 9_000): ModelBlock =>
  blockModel("ab cd", [
    wire(page, baseline, [
      [0, 2, 0],
      [3, 2, x],
    ]),
  ])!;

function layout(entries: [ordinal: number, digest: string, m: ModelBlock][]) {
  return {
    blocks: entries.map(([ordinal, digest]) => ({ ordinal, digest })),
    models: new Map(entries.map(([o, , m]) => [o, m])),
  };
}

describe("assignIds", () => {
  it("keeps a block's prefix at the same start with the same x key", () => {
    const a = layout([
      [0, "d", model()],
      [1, "d", model()],
    ]);
    const starts = new Map([
      [0, 0],
      [1, 10],
    ]);
    const first = assignIds(a, null, starts);
    const b = layout([
      [0, "d", model()],
      [1, "d", model()],
    ]);
    const next = assignIds(b, null, starts, { ids: first, starts });
    expect(next.byOrdinal).toEqual(first.byOrdinal);
  });

  it("gives copies of one paragraph their own prefixes, and an edited copy a new one", () => {
    const starts = new Map([
      [0, 0],
      [1, 10],
    ]);
    const first = assignIds(
      layout([
        [0, "d", model()],
        [1, "d", model()],
      ]),
      null,
      starts,
    );
    expect(first.byOrdinal.get(0)).not.toBe(first.byOrdinal.get(1));
    const before = nextIdNumber();
    const next = assignIds(
      layout([
        [0, "d", model()],
        [1, "e", model()],
      ]),
      null,
      starts,
      { ids: first, starts },
    );
    expect(next.byOrdinal.get(0)).toBe(first.byOrdinal.get(0));
    expect(next.byOrdinal.get(1)).toBe(`pmd-pe-x${before}`);
    expect(nextIdNumber()).toBe(before + 1);
  });

  it("takes a new prefix when the block moved, or its words moved", () => {
    const first = assignIds(layout([[0, "d", model()]]), null, new Map([[0, 0]]));
    const was = { ids: first, starts: new Map([[0, 0]]) };
    const moved = assignIds(layout([[0, "d", model()]]), null, new Map([[0, 5]]), was);
    expect(moved.byOrdinal.get(0)).not.toBe(first.byOrdinal.get(0));
    const shifted = assignIds(
      layout([[0, "d", model(0, 10_000, 9_500)]]),
      null,
      new Map([[0, 0]]),
      was,
    );
    expect(shifted.byOrdinal.get(0)).not.toBe(first.byOrdinal.get(0));
  });

  it("keys on x alone: a new page or baseline keeps the prefix", () => {
    expect(xKey("d", model(0, 10_000), ["f"])).toBe(xKey("d", model(3, 40_000), ["f"]));
    expect(xKey("d", model(), ["f"])).not.toBe(xKey("d", model(), ["g"]));
    const first = assignIds(layout([[0, "d", model()]]), null, new Map([[0, 0]]));
    const next = assignIds(layout([[0, "d", model(2, 30_000)]]), null, new Map([[0, 0]]), {
      ids: first,
      starts: new Map([[0, 0]]),
    });
    expect(next.byOrdinal.get(0)).toBe(first.byOrdinal.get(0));
  });

  it("never hands one old prefix to two blocks", () => {
    const first = assignIds(layout([[0, "d", model()]]), null, new Map([[0, 0]]));
    const next = assignIds(
      layout([
        [0, "d", model()],
        [1, "d", model()],
      ]),
      null,
      new Map([
        [0, 0],
        [1, 0],
      ]),
      { ids: first, starts: new Map([[0, 0]]) },
    );
    expect(new Set(next.byOrdinal.values()).size).toBe(2);
  });
});

describe("relaidPages", () => {
  const kept = (m: ModelBlock): Lengths =>
    ({ wants: wantsOf(m), page: m.lines[0].page }) as unknown as Lengths;

  it("reads the pages rebuilt, plus the old and new pages of a block not kept or moved", () => {
    const stay = model(1);
    const moved = model(4);
    const known = new Map([
      ["a", kept(stay)],
      ["b", kept(model(2))],
    ]);
    const pages = relaidPages(
      new Set([7]),
      [
        { prefix: "a", model: stay },
        { prefix: "b", model: moved },
        { prefix: "c", model: model(5) },
      ],
      known,
    );
    expect([...pages].sort((x, y) => x - y)).toEqual([2, 4, 5, 7]);
  });

  it("reads nothing more when every block is kept where it was", () => {
    const m = model(3);
    expect([
      ...relaidPages(new Set(), [{ prefix: "a", model: m }], new Map([["a", kept(m)]])),
    ]).toEqual([]);
  });
});

describe("prefixes are names, not numbers", () => {
  it("only block-ids.ts spells the prefix; everyone else asks it (prefixOf, ordinalOf)", () => {
    // A prefix's number says nothing about its block since PR 4.7: reading an
    // ordinal or a layout position out of one would be wrong after a re-layout.
    const dir = path.resolve(__dirname, "../../../src/client/editor/pmd-page-edit");
    const spelled = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && f !== "block-ids.ts")
      .filter((f) => /pmd-pe-x|\bpe\$\{|"pe" *\+/.test(readFileSync(path.join(dir, f), "utf8")));
    expect(spelled).toEqual([]);
  });
});
