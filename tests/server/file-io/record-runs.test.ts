import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SAMPLES, samplePath } from "../../../scripts/pmd-fidelity/constants.js";
import {
  PmdLayout,
  prepareForLayout,
  wasm,
} from "../../../src/server/file-io/pmd/layout-engine.js";
import {
  RECORD_KINDS,
  RecordRunsError,
  readRuns,
} from "../../../src/server/file-io/pmd/record-runs.js";

const HEAD = "version 1\nface serif-regular\npage 595276 841890 i\n";

describe("readRuns", () => {
  it("reads a run's font, block and words", () => {
    const out = readRuns(
      `${HEAD}block 7\nfont 0 11000 444444 tnum=1 liga=0\ntext 138194 94578 A 102000 two\\swords 150000 a\\\\b\n`,
    );
    expect(out.faces).toEqual(["serif-regular"]);
    expect(out.pages).toHaveLength(1);
    expect(out.pages[0].runs).toEqual([
      {
        block: 7,
        baseline: 138194,
        face: 0,
        size: 11000,
        colour: "444444",
        features: [
          ["tnum", 1],
          ["liga", 0],
        ],
        lang: null,
        words: [
          { x: 94578, text: "A" },
          { x: 102000, text: "two words" },
          { x: 150000, text: "a\\b" },
        ],
      },
    ]);
  });

  it("reads a size of exactly 1 pt", () => {
    expect(readRuns(`${HEAD}font 0 1000 000000\ntext 1 1 a\n`).pages[0].runs[0].size).toBe(1000);
  });

  it("refuses a record with no version line, or a second one", () => {
    expect(() => readRuns("face serif-regular\n")).toThrow(RecordRunsError);
    expect(() => readRuns(`${HEAD}version 1\n`)).toThrow(RecordRunsError);
  });

  it("refuses a blank line anywhere but the final newline", () => {
    expect(() => readRuns(`\n${HEAD}`)).toThrow(RecordRunsError);
    expect(() => readRuns(`${HEAD}\nfont 0 11 000000\n`)).toThrow(RecordRunsError);
    expect(() => readRuns(`${HEAD}\n`)).toThrow(RecordRunsError);
    expect(readRuns(HEAD.slice(0, -1)).pages).toHaveLength(1);
  });

  it("refuses a record version it does not know", () => {
    expect(() => readRuns("version 2\n")).toThrow(RecordRunsError);
  });

  it("marks a list marker's run with block -1", () => {
    const out = readRuns(`${HEAD}marker 22\nfont 0 11000 000000\ntext 100 100 1.\n`);
    expect(out.pages[0].runs[0].block).toBe(-1);
  });

  it.each([
    ["an unknown kind", "glyph 1 2\n"],
    ["a colour that is not hex", "font 0 11000 red\ntext 1 1 a\n"],
    ["a colour with CSS in it", "font 0 11000 000000;x\ntext 1 1 a\n"],
    ["an undeclared face", "font 1 11000 000000\ntext 1 1 a\n"],
    ["a negative face", "font -1 11000 000000\ntext 1 1 a\n"],
    ["a size of zero", "font 0 0 000000\ntext 1 1 a\n"],
    ["a size under 1 pt", "font 0 999 000000\ntext 1 1 a\n"],
    ["a size over 1,000 pt", "font 0 1000001 000000\ntext 1 1 a\n"],
    ["a size that is not an integer", "font 0 11e3 000000\ntext 1 1 a\n"],
    ["a feature tag with quotes", 'font 0 11000 000000 "a"=1\ntext 1 1 a\n'],
    ["a feature value over 65,535", "font 0 11000 000000 tnum=65536\ntext 1 1 a\n"],
    ["a feature tag of three letters", "font 0 11000 000000 tnu=1\ntext 1 1 a\n"],
    ["an unknown escape", "font 0 11000 000000\ntext 1 1 a\\n\n"],
    ["a text line before its font", "text 1 1 a\n"],
    ["a text line with no words", "font 0 11000 000000\ntext 1\n"],
    ["a bad word x", "font 0 11000 000000\ntext 1 x a\n"],
    ["an empty word", "font 0 11000 000000\ntext 1 1 \n"],
    ["a font with no colour", "font 0 11000\ntext 1 1 a\n"],
    ["a face with no asset", "face\n"],
    ["a face with an empty asset", "face \n"],
    ["a face with two assets", "face a b\n"],
    ["a face whose asset id the file could not hold", 'face Serif";x\n'],
    ["a negative block line", "block -1\n"],
    ["a marker with no line", "marker\n"],
    ["a marker with a bad line", "marker x\n"],
    ["a page with no label", "page 1 1\n"],
    ["a block with three fields", "block 1 2 3\n"],
  ])("refuses %s", (_, tail) => {
    expect(() => readRuns(HEAD + tail)).toThrow(RecordRunsError);
  });

  it("knows every line kind the pinned engine writes for the samples", async () => {
    const module = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));
    const seen = new Set<string>();
    for (const name of SAMPLES) {
      const src = readFileSync(samplePath(name), "utf8").replace(/\r\n/g, "\n");
      const prepared = prepareForLayout(src);
      if (!prepared.ok) throw new Error(`${name} did not prepare`);
      const record = new PmdLayout(module, prepared.text).record();
      for (const line of record.split("\n")) if (line) seen.add(line.split(" ")[0]);
      // A list item's text follows its marker glyph under its own block line,
      // so the glyph alone takes the marker sentinel (-1).
      const kinds = record.split("\n").map((l) => l.split(" ")[0]);
      kinds.forEach((k, i) => {
        if (k !== "marker") return;
        const nextText = kinds.indexOf("text", i);
        const blockAt = kinds.indexOf("block", i);
        expect(blockAt).toBeGreaterThan(nextText);
        expect(blockAt).toBeLessThan(kinds.indexOf("text", nextText + 1));
      });
      expect(readRuns(record).pages.length).toBeGreaterThan(0);
    }
    for (const kind of seen) expect(RECORD_KINDS).toContain(kind);
  });

  it("knows every line kind the save path's record check accepts", () => {
    const src = readFileSync("src/server/file-io/pmd/record-layout.ts", "utf8");
    const names = /RECORD_NAMES =\s*\/\^\(\?:([a-z|]+)\)/.exec(src)?.[1].split("|");
    expect(names?.length).toBeGreaterThan(10);
    for (const kind of names ?? []) expect(RECORD_KINDS).toContain(kind);
  });

  it("reads a page's marks, and a bad one only costs that page its marks", () => {
    const ok = readRuns(
      `${HEAD}rect 1 2 3 4 ffe98a\ncomment 1 2 3 4 note\nlink 5 6 7 8 https://x\npage 1 1 ii\nrect 1 2 -3 4 000000\n`,
    );
    expect(ok.pages[0].marks).toEqual([
      { kind: "rect", x: 1, y: 2, w: 3, h: 4, colour: "ffe98a", comment: true },
      { kind: "link", x: 5, y: 6, w: 7, h: 8 },
    ]);
    expect(ok.pages[1].marks).toBeNull();
    // A mark before any page: no page's marks are trusted, but the runs stand.
    const early = readRuns(
      `version 1\nrect 1 2 3 4 000000\n${HEAD.slice("version 1\n".length)}font 0 11000 000000\ntext 1 1 a\n`,
    );
    expect(early.pages[0].marks).toBeNull();
    expect(early.pages[0].runs).toHaveLength(1);
  });

  it("reads a page's pictures and fields; a bad one, or one before any page, costs them", () => {
    const ok = readRuns(
      `${HEAD}image 1 2 3 4 a1\nfield 5 6 7 8 name\npage 1 1 ii\nimage 1 2 -3 4 a1\n`,
    );
    expect(ok.pages[0].pictures).toEqual([
      { x: 1, y: 2, w: 3, h: 4 },
      { x: 5, y: 6, w: 7, h: 8 },
    ]);
    expect(ok.pages[1].pictures).toBeNull();
    const early = readRuns(`version 1\nimage 1 2 3 4 a1\n${HEAD.slice("version 1\n".length)}`);
    expect(early.pages[0].pictures).toBeNull();
  });

  it("keeps the font across a page line", () => {
    const runs = readRuns(`${HEAD}font 0 11000 000000\ntext 1 1 a\npage 1 1 ii\ntext 2 1 b\n`);
    expect(runs.pages[1].runs[0].size).toBe(runs.pages[0].runs[0].size);
  });

  it("refuses a known line kind with the wrong number of fields", () => {
    expect(() => readRuns(`${HEAD}rect 1 2 3 4\n`)).toThrow(RecordRunsError);
    expect(() => readRuns(`${HEAD}image\n`)).toThrow(RecordRunsError);
    expect(readRuns(`${HEAD}rect 1 2 3 4 000000\n`).pages).toHaveLength(1);
  });

  it("reads a lang line, with or without a tag", () => {
    expect(readRuns(`${HEAD}lang en-GB\nlang\n`).pages).toHaveLength(1);
    expect(() => readRuns(`${HEAD}lang en GB\n`)).toThrow(RecordRunsError);
  });

  it("sets each run in the language open around it, checked before it can reach CSS", () => {
    const out = readRuns(
      `${HEAD}font 0 11000 000000\nlang en-GB\ntext 1 1 a\nlang\ntext 2 1 b\nlang de\npage 100 100 2\ntext 3 1 c\n`,
    );
    expect(out.pages.flatMap((p) => p.runs.map((r) => r.lang))).toEqual(["en-GB", null, "de"]);
    // A tag the check refuses is dropped, never sent and never fatal to the record.
    for (const bad of ["e", "en_GB", "en-", "en-GB;x", 'a"b', "toolongtag-x", "x-pig-latin"]) {
      const runs = readRuns(`${HEAD}font 0 11000 000000\nlang ${bad}\ntext 1 1 a\n`).pages[0].runs;
      expect(runs.map((r) => r.lang)).toEqual([null]);
    }
  });
});
