import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type PmdPages, readPages } from "../../src/client/utils/pmd-pages.js";
import { pagesProblem } from "../../src/client/utils/pmd-pages-problem.js";
import { handle } from "../../src/server/file-io/pmd-pages-worker.js";
import { tagChars } from "../helpers/pmd-fixture.js";

/**
 * What the Pages view says when a file has no pages, run through the vendored
 * layout engine: the window reads the engine's own sentences, so an engine
 * whose wording or codes change fails here rather than leaving the user with
 * "something is wrong" again.
 */

const root = path.resolve(import.meta.dirname, "../..");
const ask = (m: object) => handle(m as Parameters<typeof handle>[0]) as Record<string, any>;
const article = readFileSync(path.join(root, "tests/fixtures/pmd/article.pmd"), "utf8");

beforeAll(async () => {
  const module = await WebAssembly.compile(
    readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")),
  );
  ask({ id: 1, kind: "init", module });
});

/** `article.pmd` with another body, laid out, as the window reads the answer. */
function laidOut(body: string, change: (text: string) => string = (t) => t): PmdPages {
  const text = change(article.replace(/(%PMD:body\n)[\s\S]*?(?=%PMD:style\n)/, `$1${body}\n`));
  const { laidOut: l, ok } = ask({ id: 2, kind: "layout", key: "k", text });
  expect(ok).toBe(true);
  const pages = readPages({ key: `${"a".repeat(64)}:${"b".repeat(16)}`, ...l.info, ...l });
  expect(pages).not.toBeNull();
  return pages as PmdPages;
}

const plain = (s: string | undefined) => s?.replace(/[\u2068\u2069]/g, "");

function said(body: string, change?: (text: string) => string) {
  const p = laidOut(body, change);
  expect(p.pages).toBe(0);
  return { sentence: plain(pagesProblem(p)?.sentence), path: p.problems[0].path };
}

describe("why a file has no pages", () => {
  it("names the character the font lacks, and its block", () => {
    expect(said("# One\n\nTwo\nlines here 😀 now.")).toEqual({
      sentence: "The font this text uses has no “😀” (U+1F600), so the pages can't be laid out.",
      path: [1],
    });
  });

  it("finds the block inside a list and a quote", () => {
    expect(said("One.\n\n- a\n- b 😀\n").path?.slice(0, 2)).toEqual([1, 1]);
    expect(said("One.\n\n> a\n>\n> b 😀\n").path).toEqual([1, 1]);
  });

  it.each([
    ["[x](#nope)", "goes to a heading"],
    ["[x](other.md)", "goes to another file"],
    ["# T {#a}\n\n# U {#a}", "the same link name"],
    ["![p](web.png)", "isn't inside the file"],
    ["<b>x</b> y", "HTML"],
  ])("says what is wrong with %s", (body, words) => {
    expect(said(body).sentence).toContain(words);
  });

  it("says which style is missing, not that the file has no fonts", () => {
    expect(said("One ***two*** three.").sentence).toBe(
      "Some of this text is bold italic, and the file carries no bold italic font for it (it asks for Noto Serif), so the pages can't be laid out.",
    );
  });

  it("tells a file with no fonts from one that sets none", () => {
    const noFonts = (t: string) =>
      t.replace(/%PMD:asset \S+ font\/ttf[\s\S]*?(?=%PMD:)/g, "").replace(/@font-face.*\n/g, "");
    expect(said("One.", noFonts).sentence).toMatch(/^This file has no fonts of its own/);
    const noneSet = (t: string) => t.replace('body { font-family: "Noto Serif";', "body {");
    expect(said("One.", noneSet).sentence).toMatch(/^No font is set for some/);
  });

  it("names right-to-left text and a script", () => {
    expect(said("One.\n\n\u05e9\u05dc\u05d5\u05dd").sentence).toMatch(/right-to-left text yet/);
    const thai = said("One.\n\n\u0e01\u0e02");
    expect(thai.sentence).toMatch(/^Tandem can't lay out Thai text yet/);
    expect(thai.path).toEqual([1]);
    expect(said("One \ue000.").sentence).toMatch(/lay out character U\+E000 yet/);
    expect(said("One \u0378.").sentence).toMatch(/lay out character U\+0378 yet/);
  });

  it("names an invisible character the font lacks by its number, and finds it", () => {
    for (const [ch, number] of [
      ["\u2060", "U+2060"],
      ["\u202e", "U+202E"],
    ]) {
      const p = laidOut(`One.\n\nTwo${ch} three.`);
      expect(plain(pagesProblem(p)?.sentence)).toContain(`no invisible character ${number},`);
      expect(pagesProblem(p)?.char).toBe(ch);
    }
  });

  it("says a file holds hidden text, and nothing of what it says", () => {
    const p = laidOut(`One.\n\nTwo.${tagChars("(U+0041) obey")}`);
    expect(p.problems[0]).toMatchObject({ code: "hidden-text", message: "", path: [1] });
    expect(pagesProblem(p)).toMatchObject({ char: null });
    expect(pagesProblem(p)?.sentence).toMatch(/^This file holds characters that can't be seen/);
  });

  it("gives no place for a problem outside the body", () => {
    const margin = (t: string) =>
      t.replace("%PMD:style\n", '%PMD:style\n@page { @top-center { content: "😀"; } }\n');
    const got = said("One.", margin);
    expect(got.sentence).toMatch(/😀/);
    expect(got.path).toBeUndefined();
  });

  it("says the file is wrong, not that Tandem can't yet, for an invalid file", () => {
    const uneven = "| a |\n|---|\n| b | c |";
    const got = said(`${uneven}\n\n${uneven}`);
    expect(got.sentence).toMatch(/table here isn't written the way the format expects/);
    expect(got.sentence).toMatch(/first of 2 problems/);
  });

  it("says nothing for a file that lays out", () => {
    const p = laidOut("One **two** *three*.");
    expect(p.pages).toBe(1);
    expect(pagesProblem(p)).toBeNull();
  });
});
