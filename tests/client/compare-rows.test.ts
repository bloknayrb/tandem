/**
 * `buildDiffRows` (ADR-057 PR 4): the compare view's unified diff of another
 * version against the document now.
 */

import { describe, expect, it } from "vitest";
import {
  buildDiffRows,
  buildSideRows,
  DIFF_CONTEXT_LINES,
  MAX_DIFF_ROWS,
} from "../../src/client/utils/compare.js";

const kinds = (rows: ReturnType<typeof buildDiffRows>) => rows?.map((r) => r.kind);

describe("buildDiffRows", () => {
  it("no differences is an empty list", () => {
    expect(buildDiffRows("a\nb\n", "a\nb\n")).toEqual([]);
  });

  it("a difference only in the final newline is no difference", () => {
    expect(buildDiffRows("a\nb", "a\nb\n")).toEqual([]);
  });

  it("marks lines only in the other version as removed and only in the document as added", () => {
    const rows = buildDiffRows("keep\nold only\n", "keep\nnew only\nextra\n");
    expect(rows).toEqual(
      expect.arrayContaining([
        { kind: "same", text: "keep" },
        expect.objectContaining({ kind: "remove", text: "old only" }),
        expect.objectContaining({ kind: "add", text: "new only" }),
        expect.objectContaining({ kind: "add", text: "extra" }),
      ]),
    );
  });

  it("highlights the changed words of an equal-sized replaced block", () => {
    const rows = buildDiffRows("the quick fox\n", "the slow fox\n");
    const removed = rows?.find((r) => r.kind === "remove");
    const added = rows?.find((r) => r.kind === "add");
    expect(removed && "segments" in removed && removed.segments).toEqual(
      expect.arrayContaining([{ text: "quick", changed: true }]),
    );
    expect(added && "segments" in added && added.segments).toEqual(
      expect.arrayContaining([{ text: "slow", changed: true }]),
    );
  });

  it("collapses long unchanged runs to the context around each change", () => {
    const body = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    const other = `${body.join("\n")}\n`;
    const changed = [...body];
    changed[20] = "line 20 edited";
    const rows = buildDiffRows(other, `${changed.join("\n")}\n`);
    const gaps = rows?.filter((r) => r.kind === "gap") ?? [];
    expect(gaps).toHaveLength(2);
    // Context kept on both sides of the change.
    const firstChange = rows?.findIndex((r) => r.kind !== "same" && r.kind !== "gap") ?? -1;
    expect(kinds(rows)?.slice(firstChange - DIFF_CONTEXT_LINES, firstChange)).toEqual(
      Array(DIFF_CONTEXT_LINES).fill("same"),
    );
  });

  it("gives up (null) when the diff exceeds its time budget", () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join("\n");
    // A zero budget: the line diff is abandoned before it finishes.
    expect(buildDiffRows(a, b, 0)).toBeNull();
  });

  it("returns at most MAX_DIFF_ROWS rows and counts the rest in one more row", () => {
    const n = MAX_DIFF_ROWS + 500;
    const other = Array.from({ length: n }, (_, i) => `x${i}`).join("\n");
    const current = Array.from({ length: n }, (_, i) => (i % 2 ? `x${i}` : `y${i}`)).join("\n");
    const rows = buildDiffRows(other, current, 10_000) ?? [];
    expect(rows).toHaveLength(MAX_DIFF_ROWS + 1);
    const last = rows[rows.length - 1];
    expect(last.kind).toBe("more");
    expect(last.kind === "more" && last.count).toBeGreaterThan(0);
  });

  it("counts the hidden lines behind a gap past the cap, not just its row", () => {
    const head = Array.from({ length: 1100 }, (_, i) => `h${i}`);
    const same = Array.from({ length: 5000 }, (_, i) => `s${i}`);
    const other = [...head, ...same, "end old"].join("\n");
    const current = [...head.map((l) => `${l}!`), ...same, "end new"].join("\n");
    const rows = buildDiffRows(other, current, 10_000) ?? [];
    const last = rows[rows.length - 1];
    // 200 added rows, 3 context + a 4,994-line gap + 3 context, then the final pair.
    expect(last).toEqual({ kind: "more", count: 200 + 3 + 4994 + 3 + 2 });
  });

  it("shows changed lines whole once the word-diff time budget is spent", () => {
    const rows = buildDiffRows("the quick fox\n", "the slow fox\n", 1500, 0) ?? [];
    expect(rows.map((r) => r.kind)).toEqual(["remove", "add"]);
    for (const r of rows) expect("segments" in r && r.segments).toBeFalsy();
  });
});

describe("buildSideRows", () => {
  it("puts a replaced run level, the shorter side running out first", () => {
    const rows = buildSideRows("keep\nold\n", "keep\nnew 1\nnew 2\n");
    expect(rows).toEqual([
      { kind: "same", text: "keep" },
      { kind: "change", other: { text: "old" }, current: { text: "new 1" } },
      { kind: "change", other: undefined, current: { text: "new 2" } },
    ]);
  });

  it("shows a line only one version has beside nothing", () => {
    expect(buildSideRows("a\nb\n", "a\n")).toEqual([
      { kind: "same", text: "a" },
      { kind: "change", other: { text: "b" }, current: undefined },
    ]);
  });

  it("marks the changed words of an equal-sized run on both sides", () => {
    const row = buildSideRows("the quick fox\n", "the slow fox\n")?.[0];
    expect(row?.kind === "change" && row.other?.segments).toEqual(
      expect.arrayContaining([{ text: "quick", changed: true }]),
    );
    expect(row?.kind === "change" && row.current?.segments).toEqual(
      expect.arrayContaining([{ text: "slow", changed: true }]),
    );
  });

  it("a replacement past the cap still shows both sides of every row it has", () => {
    const n = MAX_DIFF_ROWS + 500;
    const lines = (p: string) => Array.from({ length: n }, (_, i) => `${p}${i}`).join("\n");
    const rows = buildSideRows(lines("x"), lines("y"), 10_000) ?? [];
    expect(rows).toHaveLength(MAX_DIFF_ROWS + 1);
    for (const r of rows.slice(0, -1)) {
      expect(r.kind === "change" && r.other !== undefined && r.current !== undefined).toBe(true);
    }
    // 500 lines hidden on each side, the number one column gives too.
    expect(rows.at(-1)).toEqual({ kind: "more", count: 1000 });
    expect(buildDiffRows(lines("x"), lines("y"), 10_000)?.at(-1)).toEqual({
      kind: "more",
      count: 2 * n - MAX_DIFF_ROWS,
    });
  });

  it("counts both sides of a replacement wholly past the cap", () => {
    const head = Array.from({ length: MAX_DIFF_ROWS }, (_, i) => `h${i}`);
    const same = ["s1", "s2"];
    const other = [...head, ...same, "old 1", "old 2"].join("\n");
    const current = [...head.map((l) => `${l}!`), ...same, "new 1"].join("\n");
    expect(buildSideRows(other, current, 10_000)?.at(-1)).toEqual({ kind: "more", count: 2 + 3 });
  });

  it("agrees with the one-column view on no differences and on giving up", () => {
    expect(buildSideRows("a\n", "a")).toEqual([]);
    const many = (p: string) => Array.from({ length: 3000 }, (_, i) => `${p}${i}`).join("\n");
    expect(buildSideRows(many("a"), many("b"), 0)).toBeNull();
  });
});
