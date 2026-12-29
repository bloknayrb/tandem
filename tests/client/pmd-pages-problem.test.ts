import { Schema } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import type { PmdPages, PmdPagesProblem } from "../../src/client/utils/pmd-pages.js";
import { pagesProblem, problemPlace } from "../../src/client/utils/pmd-pages-problem.js";

/** Where the Pages view says a problem is, and what it makes of a hostile file's words. */

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    text: {},
  },
  marks: { strong: {} },
});
const doc = (...paras: string[]) =>
  schema.node(
    "doc",
    null,
    paras.map((t) => schema.node("paragraph", null, t ? [schema.text(t)] : [])),
  );

const glyph = (char: string, number: string, path?: number[]): PmdPagesProblem => ({
  line: 9,
  code: "missing-glyph",
  message: `no embedded font has a glyph for \`${char}\` (U+${number})`,
  warning: false,
  ...(path ? { path } : {}),
});

function answer(problem: PmdPagesProblem, blocks = 2): PmdPages {
  return {
    key: "k",
    pages: 0,
    width: 0,
    height: 0,
    labels: [],
    problems: [problem],
    carriesFonts: true,
    replacedImages: 0,
    live: true,
    unmerged: false,
    hits: false,
    kinds: Array.from({ length: blocks }, () => "paragraph"),
    editOnPages: [],
    layoutMs: 1,
  };
}

const plain = (s: string | undefined) => s?.replace(/[\u2068\u2069]/g, "");

describe("problemPlace", () => {
  it("points at a character that stands once in the block", () => {
    const d = doc("One.", "The launch went well 😀 and everyone went home early.");
    const place = problemPlace(d, answer(glyph("😀", "1F600", [1])));
    expect(plain(place?.words)).toBe("It is here: “…launch went well 😀 and everyone went…”");
    expect(d.textBetween(place?.pos ?? 0, (place?.pos ?? 0) + 2)).toBe("😀");
  });

  it("gives only the block when the character stands twice, or not at all", () => {
    const start = /^It is in or near the text that starts/;
    const twice = problemPlace(doc("One.", "日 then 日"), answer(glyph("日", "65E5", [1])));
    expect(twice?.words).toMatch(start);
    expect(twice?.pos).toBe(7);
    const none = problemPlace(doc("One.", "A form field"), answer(glyph("😀", "1F600", [1])));
    expect(none?.words).toMatch(start);
  });

  it("does not blame a bullet or a digit in the text, which the layout also draws", () => {
    for (const [char, number] of [
      ["•", "2022"],
      ["1", "0031"],
    ]) {
      const place = problemPlace(doc("One.", `a ${char} b`), answer(glyph(char, number, [1])));
      expect(place?.words).toMatch(/in or near/);
    }
  });

  it("gives no place without a path, or once the blocks have changed", () => {
    expect(problemPlace(doc("One.", "😀"), answer(glyph("😀", "1F600")))).toBeNull();
    expect(problemPlace(doc("One."), answer(glyph("😀", "1F600", [1])))).toBeNull();
  });

  it("keeps a whole word that ends exactly where the quote does", () => {
    // "launch went very ok " and " it all went well ok" are 20 characters each.
    const d = doc("One.", "The launch went very ok 日 it all went well ok then");
    const place = problemPlace(d, answer(glyph("日", "65E5", [1])));
    expect(plain(place?.words)).toBe("It is here: “…launch went very ok 日 it all went well ok…”");
  });

  it("quotes across bold text", () => {
    const bold = schema.text("launch", [schema.mark("strong")]);
    const d = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("The "), bold, schema.text(" went 日 ok")]),
    ]);
    const place = problemPlace(d, answer(glyph("日", "65E5", [0]), 1));
    expect(plain(place?.words)).toBe("It is here: “The launch went 日 ok”");
  });

  it("never quotes a direction mark itself, but still goes to it", () => {
    const place = problemPlace(
      doc("One.", "ab\u2069 \u05e9"),
      answer(glyph("\u2069", "2069", [1])),
    );
    expect(place?.words).toBe("It is in or near the text that starts “\u2068ab \u05e9\u2069”");
    expect(place?.pos).toBe(9);
  });

  it("never cuts a character in half, and drops direction marks", () => {
    const place = problemPlace(
      doc("One.", `${"😁".repeat(30)}\u202e日${"😁".repeat(30)}`),
      answer(glyph("日", "65E5", [1])),
    );
    expect(plain(place?.words)).toBe(`It is here: “…${"😁".repeat(20)}日${"😁".repeat(20)}…”`);
  });
});

describe("pagesProblem", () => {
  it("gives the number of a character that can't be seen alone", () => {
    const of = (char: string, n: string) => plain(pagesProblem(answer(glyph(char, n)))?.sentence);
    expect(of("\u200b", "200B")).toMatch(/has no invisible character U\+200B/);
    expect(of("\ufe0f", "FE0F")).toMatch(/has no invisible character U\+FE0F/);
    expect(of("\u0301", "0301")).toMatch(/has no character U\+0301/);
  });

  it("falls back to plain words when the engine's sentence can't be read", () => {
    const odd = { ...glyph("x", "1F600"), message: "something new" };
    expect(pagesProblem(answer(odd))?.sentence).toBe(
      "The font this text uses has no sign for one of its characters, so the pages can't be laid out.",
    );
  });

  it("cleans and shortens a font's name", () => {
    const message = `no embedded face at weight 600: \`font-family\` is \u202eX${"y".repeat(400)}`;
    const said = pagesProblem(answer({ line: 1, code: "no-font", message, warning: false }));
    expect(said?.sentence).not.toMatch(/\u202e/);
    expect(said?.sentence).toContain(`\u2068X${"y".repeat(39)}…\u2069`);
    expect(said?.sentence).toMatch(/is weight 600, and/);
  });
});
