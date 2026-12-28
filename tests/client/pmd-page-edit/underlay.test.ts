import { describe, expect, it, vi } from "vitest";
import {
  loadUnderlay,
  MAX_UNDERLAY_PAGES,
  removedExactly,
  strippedLists,
  type UnderlayDeps,
} from "../../../src/client/editor/pmd-page-edit/underlay";
import type { PmdPages } from "../../../src/client/utils/pmd-pages";

const lines = (...pages: number[]) => ({ lines: pages.map((page) => ({ page })) });

function pagesOf(n: number): PmdPages {
  return {
    key: "k",
    pages: n,
    width: 612,
    height: 792,
    labels: [],
    problems: [],
    replacedImages: 0,
    live: true,
    unmerged: false,
    hits: true,
    kinds: [],
    editOnPages: ["chromium"],
    layoutMs: 40,
  };
}

function deps(over: Partial<UnderlayDeps> = {}): UnderlayDeps & { revoked: string[] } {
  const revoked: string[] = [];
  let made = 0;
  return {
    revoked,
    stripped: vi.fn(async (_d, _k, _n, without) => ({
      svg: "<svg x/>",
      hits: undefined,
      removed: [...without],
    })),
    whole: vi.fn(async (_d, _k, n) => ({ url: `whole-${n}`, hits: null })),
    decode: async () => ({}) as HTMLImageElement,
    makeUrl: () => `blob-${made++}`,
    revoke: (u) => revoked.push(u),
    ...over,
  };
}

describe("underlay", () => {
  it("lists each page's paired blocks in ascending order, once each", () => {
    const lists = strippedLists(
      [
        { ordinal: 4, model: lines(1, 1, 2) },
        { ordinal: 2, model: lines(1) },
      ],
      3,
    );
    expect(lists).toEqual([[], [2, 4], [4]]);
    expect(() => strippedLists([{ ordinal: 0, model: lines(3) }], 3)).toThrow();
  });

  it("accepts a stripped page only when exactly the asked blocks were removed", () => {
    expect(removedExactly([1, 2], [1, 2])).toBe(true);
    expect(removedExactly([1], [1, 2])).toBe(false);
    expect(removedExactly(null, [1])).toBe(false);
    expect(removedExactly([1, 3], [1, 2])).toBe(false);
  });

  it("asks a page with no paired block whole, and the others stripped", async () => {
    const d = deps();
    const u = await loadUnderlay("doc", pagesOf(2), [[], [3]], () => true, d);
    expect(u?.pages.map((p) => p.url)).toEqual(["whole-0", "blob-0"]);
    expect(d.whole).toHaveBeenCalledTimes(1);
    expect(d.stripped).toHaveBeenCalledWith("doc", "k", 1, [3], fetch, true);
  });

  it("refuses when any page comes back stripped of other blocks, and frees what it made", async () => {
    const d = deps({
      stripped: vi.fn(async (_d, _k, n) => ({
        svg: "<svg x/>",
        hits: undefined,
        removed: n === 1 ? [] : [1],
      })),
    });
    const u = await loadUnderlay("doc", pagesOf(3), [[1], [2], [1]], () => true, d);
    expect(u).toBeNull();
    // Every URL made was revoked.
    expect(new Set(d.revoked).size).toBe(d.revoked.length);
    expect(d.revoked.length).toBeGreaterThan(0);
  });

  it("refuses a failed decode, a stale document, and too many pages", async () => {
    const d1 = deps({ decode: async () => Promise.reject(new Error("bad")) });
    expect(await loadUnderlay("doc", pagesOf(1), [[1]], () => true, d1)).toBeNull();
    expect(d1.revoked).toEqual(["blob-0"]);
    expect(await loadUnderlay("doc", pagesOf(1), [[1]], () => false, deps())).toBeNull();
    const many = MAX_UNDERLAY_PAGES + 1;
    expect(
      await loadUnderlay("doc", pagesOf(many), Array(many).fill([]), () => true, deps()),
    ).toBeNull();
  });
});
