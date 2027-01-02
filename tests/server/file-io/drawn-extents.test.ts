/**
 * Where each laid-out block is drawn (plan pmd-render/drawn-covers, Rev 7):
 * the real samples' note box and struck task item, and the ground rules on
 * made-up pages.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bodyText, parseContainer } from "../../../src/server/file-io/pmd/container.js";
import { type DrawnBox, drawnExtents } from "../../../src/server/file-io/pmd/drawn-extents.js";
import {
  PmdLayout,
  prepareForLayout,
  wasm,
} from "../../../src/server/file-io/pmd/layout-engine.js";
import { type BodyPaths, bodyPaths } from "../../../src/server/file-io/pmd/layout-hits.js";
import {
  type RecordMark,
  type RecordRun,
  readRuns,
} from "../../../src/server/file-io/pmd/record-runs.js";

const module = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));

function extentsOf(path: string) {
  const prepared = prepareForLayout(readFileSync(path, "utf8"));
  if (!prepared.ok) throw new Error("not laid out");
  const parsed = parseContainer(prepared.text);
  if (!parsed.ok) throw new Error("not a container");
  const read = readRuns(new PmdLayout(module, prepared.text).record());
  return { read, drawn: new Map(drawnExtents(read, bodyPaths(bodyText(parsed.container)))) };
}

/** The key and boxes of the block drawn with a run whose text starts with `text`. */
function blockWith(path: string, text: string): { key: string; boxes: DrawnBox[] } {
  const { read, drawn } = extentsOf(path);
  for (const [page, p] of read.pages.entries())
    for (const run of p.runs)
      if (
        run.words
          .map((w) => w.text)
          .join(" ")
          .startsWith(text)
      )
        for (const [key, boxes] of drawn)
          if (
            boxes.some(
              (b) =>
                b[0] === page &&
                b[1] <= run.words[0].x &&
                b[3] <= run.baseline &&
                b[4] >= run.baseline,
            )
          )
            return { key, boxes };
  throw new Error(`no block drawn with "${text}"`);
}

describe("drawn extents on the samples", () => {
  it("the report's note box: its ground and its bar inside, on the paper", () => {
    const { boxes } = blockWith("tests/fixtures/pmd/report.pmd", "Figures are");
    const b = boxes[0];
    expect(b[1]).toBeLessThanOrEqual(70866);
    expect(b[2]).toBeGreaterThanOrEqual(72866 + 451544);
    expect(b[3]).toBeLessThanOrEqual(548899);
    expect(b[4]).toBeGreaterThanOrEqual(548899 + 27400);
    expect(b[5]).toBeNull();
  });

  it("the newsletter's struck task item: its box and its strike inside", () => {
    const { boxes } = blockWith("tests/fixtures/pmd-samples/2-garden-newsletter.pmd", "Find out");
    const b = boxes[0];
    // Its drawn box (72966,705065 8400 square) and the strike line lie inside.
    expect(b[1]).toBeLessThanOrEqual(72966);
    expect(b[3]).toBeLessThanOrEqual(705065);
    expect(b[4]).toBeGreaterThanOrEqual(705065 + 8400);
    expect(b[2]).toBeGreaterThanOrEqual(192709 + 35291);
    expect(b[5]).toBeNull();
  });

  it("the newsletter's table: one box over its whole grid, rules and all", () => {
    const { key, boxes } = blockWith(
      "tests/fixtures/pmd-samples/2-garden-newsletter.pmd",
      "Sat 23 January",
    );
    const row = blockWith("tests/fixtures/pmd-samples/2-garden-newsletter.pmd", "Pruning lesson");
    expect(row.key).toBe(key);
    expect(boxes).toHaveLength(1);
    const b = boxes[0];
    // Across the body's width, from above the head row to below the last row.
    expect(b[1]).toBeLessThanOrEqual(70866);
    expect(b[2]).toBeGreaterThanOrEqual(541134);
    expect(b[4] - b[3]).toBeGreaterThan(90000);
    expect(b[5]).toBeNull();
  });
});

function run(block: number, x: number, baseline: number, text = "word"): RecordRun {
  return {
    block,
    baseline,
    face: 0,
    size: 10000,
    colour: "000000",
    features: [],
    lang: "",
    words: [{ x, text }],
  } as unknown as RecordRun;
}
const rect = (x: number, y: number, w: number, h: number, colour: string): RecordMark =>
  ({ kind: "rect", x, y, w, h, colour, comment: false }) as RecordMark;
/** Two top-level paragraphs, on lines 1 and 3: keys "0" and "1". */
const PATHS = { starts: [1, 3], paths: [[0], [1]], kinds: [], levels: [] } as unknown as BodyPaths;

function page(runs: RecordRun[], marks: RecordMark[] | null) {
  return new Map(
    drawnExtents({ faces: [], pages: [{ width: 612000, height: 792000, runs, marks }] }, PATHS),
  );
}

describe("drawn extents: grounds", () => {
  const runs = [run(1, 72000, 100000), run(3, 72000, 200000)];

  it("sends nothing for a page whose marks could not be read", () => {
    expect(page(runs, null).size).toBe(0);
  });

  it("a block on the paper takes the paper", () => {
    const b = page(runs, [])?.get("0")?.[0];
    expect(b?.[5]).toBeNull();
    expect(b?.slice(6)).toEqual([0, 612000, 0, 792000]);
  });

  it("a block inside another's shading takes that shading as its ground", () => {
    // One band behind both blocks: held by both, so it is neither's own.
    const drawn = page(runs, [rect(60000, 80000, 480000, 140000, "eef5f2")]);
    expect(drawn.get("0")?.[0][5]).toBe("eef5f2");
    expect(drawn.get("0")?.[0].slice(6)).toEqual([60000, 540000, 80000, 220000]);
  });

  it("its own shading widens the box and is not its ground", () => {
    const b = page(runs, [rect(60000, 85000, 480000, 25000, "eef5f2")]).get("0")?.[0];
    expect(b?.slice(1, 5)).toEqual([60000, 540000, 85000, 110000]);
    expect(b?.[5]).toBeNull();
  });

  it("a translucent ground gives no box", () => {
    const drawn = page(runs, [rect(60000, 80000, 480000, 140000, "eef5f280")]);
    expect(drawn.get("0")).toBeUndefined();
  });

  it("a shading of another block's crossing the box's edge gives no box", () => {
    // Holds block 3's run and reaches up into block 1's text.
    const drawn = page(runs, [rect(60000, 95000, 480000, 120000, "eef5f2")]);
    expect(drawn.get("0")).toBeUndefined();
  });

  it("two blocks' own boxes under 3 pt apart stay apart", () => {
    const near = [run(1, 72000, 100000), run(3, 72000, 115000)];
    const drawn = page(near, [
      rect(60000, 88000, 480000, 14000, "dddddd"),
      rect(60000, 103000, 480000, 17000, "cccccc"),
    ]);
    // Block 1's text depth (to 103334) is trimmed at the next shading.
    expect(drawn.get("0")?.[0][4]).toBe(103000);
    expect(drawn.get("1")?.[0][3]).toBe(103000);
  });

  it("a note box just above a bordered box keeps to its own shading; the border is the other's", () => {
    const near = [run(1, 72000, 100000), run(3, 72000, 140000)];
    const drawn = page(near, [
      // Block 1's note shading, then block 3's border (four thin rules) 2 pt below it.
      rect(60000, 85000, 480000, 25000, "eef5f2"),
      rect(60000, 112000, 480000, 1000, "333333"),
      rect(60000, 150000, 480000, 1000, "333333"),
      rect(60000, 112000, 1000, 39000, "333333"),
      rect(539000, 112000, 1000, 39000, "333333"),
    ]);
    const note = drawn.get("0")?.[0];
    const box = drawn.get("1")?.[0];
    expect(note?.slice(1, 5)).toEqual([60000, 540000, 85000, 110000]);
    expect(box?.[3]).toBeLessThanOrEqual(112000);
    expect(box?.[4]).toBeGreaterThanOrEqual(151000);
    expect(note?.[4]).toBeLessThanOrEqual(box?.[3] ?? 0);
  });

  it("a paragraph just above a bordered box keeps its box: the border cutting its depth is the other's", () => {
    const near = [run(1, 72000, 100000), run(3, 72000, 120000)];
    const drawn = page(near, [
      rect(60000, 103000, 480000, 1000, "333333"),
      rect(60000, 135000, 480000, 1000, "333333"),
      rect(60000, 103000, 1000, 33000, "333333"),
      rect(539000, 103000, 1000, 33000, "333333"),
    ]);
    expect(drawn.get("0")?.[0].slice(1, 5)).toEqual([72000, 540000, 90000, 103000]);
    expect(drawn.get("1")?.[0][3]).toBeLessThanOrEqual(103000);
  });

  it("an empty frame just below a paragraph is not the paragraph's", () => {
    const drawn = page(
      [run(1, 72000, 100000)],
      [
        rect(60000, 103000, 480000, 1000, "333333"),
        rect(60000, 150000, 480000, 1000, "333333"),
        rect(60000, 103000, 1000, 48000, "333333"),
        rect(539000, 103000, 1000, 48000, "333333"),
      ],
    );
    expect(drawn.get("0")?.[0][4]).toBe(103000);
  });

  it("a box over a picture or a form field is not sent, nor any where pictures are unread", () => {
    const sheet = (pictures: { x: number; y: number; w: number; h: number }[] | null) =>
      new Map(
        drawnExtents(
          {
            faces: [],
            pages: [
              { width: 612000, height: 792000, runs: [run(1, 72000, 100000)], marks: [], pictures },
            ],
          },
          PATHS,
        ),
      );
    expect(sheet([{ x: 400000, y: 80000, w: 100000, h: 60000 }]).get("0")).toBeUndefined();
    expect(sheet(null).get("0")).toBeUndefined();
    expect(sheet([{ x: 400000, y: 300000, w: 100000, h: 60000 }]).get("0")).toBeDefined();
  });

  it("a box reaches as far right as a line does, on a page of indented runs", () => {
    const long = run(1, 90000, 100000);
    long.words = [
      { x: 90000, text: "a" },
      { x: 500000, text: "wheelbarrow" },
    ];
    // The leftmost run is at 90 pt, so width less it is 522 pt: the last word ends further.
    expect(page([long], []).get("0")?.[0][2]).toBeGreaterThanOrEqual(560000);
  });

  it("a long last word's guessed end stays on the page, and inside a band it shares", () => {
    const url = run(1, 72000, 100000, "https://example.org/a-very-long-address-indeed");
    url.words[0].x = 350000;
    expect(page([url, run(3, 72000, 200000)], []).get("0")?.[0][2]).toBeLessThanOrEqual(612000);
    // One band behind both blocks (the ground of each): the guess is brought back to its edge.
    const drawn = page(
      [url, run(3, 72000, 200000)],
      [rect(60000, 80000, 480000, 140000, "eef5f2")],
    );
    const b = drawn.get("0")?.[0];
    expect(b?.[2]).toBe(540000);
    expect(b?.[5]).toBe("eef5f2");
  });

  it("a block on two pages gets a box on each, and none where marks are unread", () => {
    const sheet = (marks: RecordMark[] | null) => ({
      width: 612000,
      height: 792000,
      runs: [run(1, 72000, 100000)],
      marks,
    });
    const drawn = new Map(
      drawnExtents({ faces: [], pages: [sheet([]), sheet(null), sheet([])] }, PATHS),
    );
    expect(drawn.get("0")?.map((b) => b[0])).toEqual([0, 2]);
  });
});
