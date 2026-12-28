// PR 4.5: a keystroke's pass reads only the pages its edit changed, plus the
// first line of the page after each, which absorbs what moved above it; a
// first line that still moved pulls its page in, and the next.
import { describe, expect, it } from "vitest";
import {
  CHAIN_PX,
  type LineRef,
  type PassScope,
  verticalPages,
} from "../../../src/client/editor/pmd-page-edit/page-pass";
import type { VLine } from "../../../src/client/editor/pmd-page-edit/vertical";

/** Two lines on each of pages 0..5, baselines 100 and 200. */
const REFS: LineRef[] = [0, 1, 2, 3, 4, 5].flatMap((page) => [
  { block: page, line: 0, page, want: 100 },
  { block: page, line: 1, page, want: 200 },
]);

function kept(): Map<number, number> {
  return new Map([0, 1, 2, 3, 4, 5].map((p) => [p, 100]));
}

/** A settle whose reading puts each page's first line `moved(page)` px off its kept 100. */
function settler(moved: (page: number) => number, calls: number[][]) {
  return (sel: readonly LineRef[]): VLine[] => {
    calls.push([...new Set(sel.map((r) => r.page))]);
    return sel.map((r) => ({
      page: r.page,
      want: r.want,
      got: r.want + (r.line === 0 ? moved(r.page) : 0),
      length: 0,
    }));
  };
}

describe("verticalPages", () => {
  it("reads every page when nothing says which changed", () => {
    const calls: number[][] = [];
    const scope: PassScope = { dirty: null, kept: new Map() };
    const sel = verticalPages(
      REFS,
      scope,
      new Set(),
      settler(() => 0, calls),
    );
    expect(sel).toHaveLength(REFS.length);
    expect(calls).toEqual([[0, 1, 2, 3, 4, 5]]);
    expect([...scope.kept.keys()]).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("reads a dirty page and the next page's first line absorbs the move", () => {
    const calls: number[][] = [];
    const scope: PassScope = { dirty: new Set([2]), kept: kept() };
    verticalPages(
      REFS,
      scope,
      new Set(),
      settler(() => 0, calls),
    );
    expect(calls).toEqual([[2, 3]]);
  });

  it("pulls in each page whose first line is still pushed, and the one after", () => {
    const calls: number[][] = [];
    const scope: PassScope = { dirty: new Set([1]), kept: kept() };
    // Page 2's first line could not absorb (its spacer is at zero); page 3's did.
    const moved = (p: number) => (p === 2 ? 4 : 0);
    verticalPages(REFS, scope, new Set(), settler(moved, calls));
    expect(calls).toEqual([
      [1, 2],
      [1, 2, 3],
    ]);
    expect(scope.kept.get(2)).toBe(104);
  });

  it("leaves a first line within the chain's tolerance where it is", () => {
    const calls: number[][] = [];
    const scope: PassScope = { dirty: new Set([0]), kept: kept() };
    verticalPages(
      REFS,
      scope,
      new Set(),
      settler(() => CHAIN_PX / 2, calls),
    );
    expect(calls).toEqual([[0, 1]]);
  });

  it("reads a page with no kept reading, and every page of a block measured fresh", () => {
    const calls: number[][] = [];
    const k = kept();
    k.delete(4);
    const scope: PassScope = { dirty: new Set([3]), kept: k };
    verticalPages(
      REFS,
      scope,
      new Set([0]),
      settler(() => 0, calls),
    );
    expect(calls).toEqual([
      [0, 1, 3, 4],
      [0, 1, 3, 4, 5],
    ]);
  });
});
