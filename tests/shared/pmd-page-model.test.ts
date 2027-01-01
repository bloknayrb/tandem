import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blockModel, LANG_TAG, pieces, type WireRun } from "../../src/shared/pmd/page-model.js";

const PX = 96 / 72 / 1000;

function run(
  page: number,
  baseline: number,
  words: [number, number, number, number?][],
  face = 0,
): WireRun {
  return {
    page,
    baseline,
    face,
    size: 10_500,
    colour: "000000",
    features: [],
    lang: null,
    words: words.map(([o, l, x, f]) => [o, l, x, f ?? 0]),
  };
}

describe("blockModel", () => {
  it("admits a soft line end between words only where the editor draws it as a space (fault 7)", () => {
    const text = "ab\ncd";
    const two = [run(0, 10_000, [[0, 2, 0]]), run(0, 24_000, [[3, 2, 0]])];
    const one = [
      run(0, 10_000, [
        [0, 2, 0],
        [3, 2, 20_000],
      ]),
    ];
    // Not named as soft: refused, across a line end and on one line.
    expect(blockModel(text, two)).toBeNull();
    expect(blockModel(text, one)).toBeNull();
    expect(blockModel(text, two, { softs: [2] })).not.toBeNull();
    expect(blockModel(text, one, { softs: [2] })).not.toBeNull();
    // An offset that doesn't hold a line end is ignored.
    expect(blockModel("ab cd", one, { softs: [1] })).not.toBeNull();
    expect(blockModel("ab\tcd", one, { softs: [2] })).toBeNull();
    // Never at either end of the block, soft or not.
    expect(blockModel("\nab", [run(0, 10_000, [[1, 2, 0]])], { softs: [0] })).toBeNull();
    expect(blockModel("ab\n", [run(0, 10_000, [[0, 2, 0]])], { softs: [2] })).toBeNull();
    // Inside a gap of two: the first keeps its glyph, the rest draw with no width.
    const gap = blockModel(
      "ab \ncd",
      [
        run(0, 10_000, [
          [0, 2, 0],
          [4, 2, 20_000],
        ]),
      ],
      {
        softs: [3],
      },
    );
    expect(pieces(gap!, "k")).toContainEqual({ kind: "zero", at: 3 });
  });

  it("refuses a run whose language is not a tag", () => {
    for (const lang of ['en" onclick="x', "x-private", "en_US", ""])
      expect(blockModel("ab", [{ ...run(0, 10_000, [[0, 2, 0]]), lang }])).toBeNull();
    expect(blockModel("ab", [{ ...run(0, 10_000, [[0, 2, 0]]), lang: "de-CH" }])).not.toBeNull();
  });

  it("draws a heading's hidden {#id} with no width, and no word may reach into it", () => {
    const text = "Title {#top}";
    const words = [run(0, 10_000, [[0, 5, 0]])];
    expect(blockModel(text, words)).toBeNull(); // "{#top}" is not a gap
    const m = blockModel(text, words, { drawn: 6 });
    expect(m?.drawn).toBe(6);
    expect(pieces(m!, "k")).toContainEqual({ kind: "hidden", from: 6, to: 12 });
    expect(pieces(m!, "k")).toContainEqual({ kind: "zero", at: 5 });
    expect(blockModel(text, [run(0, 10_000, [[0, 8, 0]])], { drawn: 6 })).toBeNull();
    for (const bad of [-1, 13, 1.5]) expect(blockModel(text, words, { drawn: bad })).toBeNull();
  });

  it("takes a hard break only between two engine lines, and draws no width on it", () => {
    const L = "\ufffc";
    // "ab" | break | "cd": the engine breaks the line at the break.
    const text = `ab${L}cd`;
    const two = [run(0, 10_000, [[0, 2, 0]]), run(0, 22_000, [[3, 2, 0]])];
    expect(blockModel(text, two)).toBeNull(); // a leaf that is not a hard break
    const m = blockModel(text, two, { breaks: [2] });
    expect(m?.breaks).toEqual([2]);
    expect(pieces(m!, "k").some((p) => "at" in p && p.at === 2 && p.kind === "zero")).toBe(false);
    // Inside a line, or where the text holds no leaf: refused.
    const one = [
      run(0, 10_000, [
        [0, 2, 0],
        [3, 2, 9_000],
      ]),
    ];
    expect(blockModel(text, one, { breaks: [2] })).toBeNull();
    expect(
      blockModel(
        "ab cd",
        two.map((r, i) => ({ ...r, words: [[i * 3, 2, 0, 0]] })),
        { breaks: [2] },
      ),
    ).toBeNull();
    // Two breaks between the same two lines: refused.
    const t2 = `ab${L}${L}cd`;
    const two2 = [run(0, 10_000, [[0, 2, 0]]), run(0, 22_000, [[4, 2, 0]])];
    expect(blockModel(t2, two2, { breaks: [2, 3] })).toBeNull();
  });

  it("checks a language tag exactly as the server's readRuns does", () => {
    const server = readFileSync("src/server/file-io/pmd/record-runs.ts", "utf8");
    expect(server).toContain(`const LANG = /${LANG_TAG.source}/;`);
  });

  it("groups runs into lines by page and baseline, in text order", () => {
    // "one two three" with "three" on a second line
    const text = "one two three";
    const m = blockModel(text, [
      run(0, 30_000, [[8, 5, 72_000]]),
      run(0, 15_000, [
        [0, 3, 72_000],
        [4, 3, 90_000],
      ]),
    ]);
    expect(m).not.toBeNull();
    expect(m!.lines.map((l) => l.words.map((w) => text.slice(w.from, w.to)))).toEqual([
      ["one", "two"],
      ["three"],
    ]);
    expect(m!.lines[0].baseline).toBeCloseTo(15_000 * PX, 9);
    expect(m!.lines[0].words[1].x).toBeCloseTo(90_000 * PX, 9);
    expect(m!.runs[0].size).toBe(10.5);
  });

  it("refuses a word outside the text, overlapping words and empty ones", () => {
    expect(blockModel("ab", [run(0, 1, [[1, 5, 0]])])).toBeNull();
    expect(
      blockModel("abcd", [
        run(0, 1, [
          [0, 3, 0],
          [2, 2, 10],
        ]),
      ]),
    ).toBeNull();
    expect(blockModel("ab", [run(0, 1, [[0, 0, 0]])])).toBeNull();
    expect(blockModel("ab", [])).toBeNull();
  });

  it("refuses anything but spaces and no-break spaces between words", () => {
    expect(
      blockModel("a b", [
        run(0, 1, [
          [0, 1, 0],
          [2, 1, 10],
        ]),
      ]),
    ).not.toBeNull();
    expect(
      blockModel("a\u00a0 b", [
        run(0, 1, [
          [0, 1, 0],
          [3, 1, 10],
        ]),
      ]),
    ).not.toBeNull();
    // Drawn as itself under white-space: pre, a tab is a tab stop and a soft
    // line end breaks the line, on one line or across a line end alike.
    for (const text of ["a\tb", "a\nb"]) {
      expect(
        blockModel(text, [
          run(0, 1, [
            [0, 1, 0],
            [2, 1, 10],
          ]),
        ]),
      ).toBeNull();
      expect(blockModel(text, [run(0, 1, [[0, 1, 0]]), run(0, 2, [[2, 1, 0]])])).toBeNull();
    }
    expect(blockModel("\tab", [run(0, 1, [[1, 2, 0]])])).toBeNull();
    expect(
      blockModel("a\u2009b", [
        run(0, 1, [
          [0, 1, 0],
          [2, 1, 10],
        ]),
      ]),
    ).toBeNull();
    expect(
      blockModel("a-b", [
        run(0, 1, [
          [0, 1, 0],
          [2, 1, 10],
        ]),
      ]),
    ).toBeNull();
  });

  it("refuses a line the engine ends with a hyphen it draws itself", () => {
    expect(blockModel("ab", [run(0, 1, [[0, 2, 0, 1]])])).toBeNull();
  });

  it("refuses a non-finite x", () => {
    expect(blockModel("ab", [run(0, 1, [[0, 2, Number.NaN]])])).toBeNull();
  });

  it("refuses a run whose page, baseline or size readRuns would not admit", () => {
    const ok = run(0, 1, [[0, 2, 0]]);
    expect(blockModel("ab", [ok])).not.toBeNull();
    for (const bad of [
      { page: -1 },
      { page: 0.5 },
      { baseline: Number.NaN },
      { size: 0 },
      { size: 2_000_000 },
      { size: Number.POSITIVE_INFINITY },
    ])
      expect(blockModel("ab", [{ ...ok, ...bad }])).toBeNull();
  });

  it("refuses a word that starts inside a character, and margins cover a whole one", () => {
    const astral = "x\u{1d466}z";
    // Split after the surrogate pair's first half, or before a combining mark.
    expect(blockModel(astral, [run(0, 1, [[0, 2, 0]]), run(0, 1, [[2, 2, 9_000]], 1)])).toBeNull();
    expect(
      blockModel("e\u0301t", [run(0, 1, [[0, 1, 0]]), run(0, 1, [[1, 2, 9_000]], 1)]),
    ).toBeNull();
    // A word that starts on the astral letter: its margin covers both halves.
    const m = blockModel(astral, [run(0, 1, [[0, 1, 0]]), run(0, 1, [[1, 3, 9_000]], 1)]);
    expect(m).not.toBeNull();
    expect(pieces(m!, "k")).toContainEqual({ kind: "margin", at: 1, to: 3, id: "k-g0-0" });
    // And a line that starts with a letter and its accent keeps the two together.
    const accent = blockModel("e\u0301t", [run(0, 1, [[0, 3, 0]])]);
    expect(pieces(accent!, "k")).toContainEqual({ kind: "margin", at: 0, to: 2, id: "k-l0" });
  });
});

describe("pieces", () => {
  it("draws a gap as its first character's letter-spacing and the rest with no width", () => {
    const text = "one   two";
    const m = blockModel(text, [
      run(0, 1, [
        [0, 3, 0],
        [6, 3, 20_000],
      ]),
    ])!;
    const p = pieces(m, "k");
    expect(p).toContainEqual({ kind: "gap", at: 3, id: "k-g0-0" });
    expect(p.filter((x) => x.kind === "zero").map((x) => (x as { at: number }).at)).toEqual([4, 5]);
    expect(p).toContainEqual({ kind: "margin", at: 0, to: 1, id: "k-l0" });
    expect(p).toContainEqual({ kind: "run", from: 0, to: 9, run: 0 });
  });

  it("puts a block spacer and a baseline mark before every later line, and zeroes the break space", () => {
    const text = "one two";
    const m = blockModel(text, [run(0, 1, [[0, 3, 0]]), run(0, 2, [[4, 3, 0]])])!;
    const p = pieces(m, "k");
    expect(p).toContainEqual({ kind: "break", at: 4, id: "k-s1" });
    expect(p).toContainEqual({ kind: "mark", at: 4, id: "k-m1" });
    expect(p).toContainEqual({ kind: "zero", at: 3 });
    expect(p.some((x) => x.kind === "gap")).toBe(false);
    // the first line's run covers the break space, so the space is in its face
    expect(p).toContainEqual({ kind: "run", from: 0, to: 4, run: 0 });
  });

  it("puts line 0's spacer before the gap characters ahead of the first word", () => {
    // After them, a block-level spacer would push them onto a line box of their
    // own above line 0 (review of PR 2927).
    const m = blockModel("  one", [run(0, 1, [[2, 3, 0]])]);
    expect(m).not.toBeNull();
    const p = pieces(m!, "k");
    expect(p).toContainEqual({ kind: "break", at: 0, id: "k-s0" });
    expect(p).toContainEqual({ kind: "mark", at: 2, id: "k-m0" });
    expect(p.filter((x) => x.kind === "zero").map((x) => (x as { at: number }).at)).toEqual([0, 1]);
  });

  it("gives a word split into two runs a margin on its second part, not a gap", () => {
    const text = "unbolded";
    const m = blockModel(text, [run(0, 1, [[0, 2, 0]]), run(0, 1, [[2, 6, 9_000]], 1)])!;
    const p = pieces(m, "k");
    expect(p).toContainEqual({ kind: "margin", at: 2, to: 3, id: "k-g0-0" });
    expect(p).toContainEqual({ kind: "run", from: 0, to: 2, run: 0 });
    expect(p).toContainEqual({ kind: "run", from: 2, to: 8, run: 1 });
  });

  it("covers a gap between two runs with the first run's style", () => {
    const text = "a b";
    const m = blockModel(text, [run(0, 1, [[0, 1, 0]]), run(0, 1, [[2, 1, 9_000]], 1)])!;
    const p = pieces(m, "k");
    expect(p).toContainEqual({ kind: "run", from: 0, to: 2, run: 0 });
    expect(p).toContainEqual({ kind: "gap", at: 1, id: "k-g0-0" });
  });

  it("refuses words drawn out of reading order (rule 8)", () => {
    const text = "ab cd";
    // Right to left within a line.
    expect(
      blockModel(text, [
        run(0, 10_000, [
          [0, 2, 9_000],
          [3, 2, 0],
        ]),
      ]),
    ).toBeNull();
    // A second line above the first, or on an earlier page.
    expect(blockModel(text, [run(0, 10_000, [[0, 2, 0]]), run(0, 5_000, [[3, 2, 0]])])).toBeNull();
    expect(blockModel(text, [run(1, 10_000, [[0, 2, 0]]), run(0, 20_000, [[3, 2, 0]])])).toBeNull();
    // The same, in order, is a model.
    expect(
      blockModel(text, [run(0, 10_000, [[0, 2, 0]]), run(0, 20_000, [[3, 2, 0]])]),
    ).not.toBeNull();
    expect(
      blockModel(text, [run(0, 10_000, [[0, 2, 0]]), run(1, 5_000, [[3, 2, 0]])]),
    ).not.toBeNull();
  });

  it("refuses text the words leave uncovered at either end, and draws edge gaps with no width", () => {
    expect(blockModel("xab", [run(0, 1, [[1, 2, 0]])])).toBeNull();
    expect(blockModel("abx", [run(0, 1, [[0, 2, 0]])])).toBeNull();
    expect(blockModel("\nab", [run(0, 1, [[1, 2, 0]])])).toBeNull();
    expect(blockModel("ab\n", [run(0, 1, [[0, 2, 0]])])).toBeNull();
    const m = blockModel(" ab ", [run(0, 1, [[1, 2, 0]])])!;
    const p = pieces(m, "k");
    expect(p).toContainEqual({ kind: "zero", at: 0 });
    expect(p).toContainEqual({ kind: "zero", at: 3 });
    expect(p).toContainEqual({ kind: "run", from: 0, to: 4, run: 0 });
  });
});
