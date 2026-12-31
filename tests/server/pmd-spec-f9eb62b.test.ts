/**
 * Portable Markdown, spec aad68c6..f9eb62b: hidden text (SPEC 4,
 * `hidden-text`). The rule itself, and that Tandem finds hidden text exactly
 * where the reference implementation does. The hidden characters are written
 * as escapes here, so the file shows what it holds.
 */

import type { Paragraph, Root } from "mdast";
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { PMD_SPEC_COMMIT } from "../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../src/server/file-io/pmd/file.js";
import { fileHoldsHiddenText } from "../../src/server/file-io/pmd/hidden-text.js";
import { PmdLayout, type WasmModule } from "../../src/server/file-io/pmd/layout-engine.js";
import { engineModule } from "../../src/server/file-io/pmd-pages.js";
import { holdsHiddenText, holdsInvisible, withoutHiddenText } from "../../src/shared/pmd/hidden.js";
import { ENGLAND_FLAG, tagChars } from "../helpers/pmd-fixture.js";

let engine: WasmModule;
beforeAll(async () => {
  engine = (await engineModule()).module;
});

const ZW = "\u200b";
const REF = "&#x200B;";
const END = "\u{e007f}";

const file = (body: string, rest = "") =>
  `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${rest}%PMD:end\n`;
const codes = (text: string) => new PmdLayout(engine, text).info.problems.map((p) => p.code);

function editorTree(text: string): Root {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(text).tree);
  return yDocToMdast(doc);
}

describe("PMD spec pin", () => {
  it("follows spec f9eb62b", () => {
    expect(PMD_SPEC_COMMIT).toBe("f9eb62ba6b1797c403675a2c0bd06a3ba322ded2");
  });
});

describe("what hidden text is", () => {
  it.each([
    ["one or two invisible characters", `a${ZW}\u200db`],
    ["an emoji's joiners and selectors", "👩\u200d❤\ufe0f\u200d👨"],
    ["a Persian word's joiner", "می\u200cخواهم"],
    ["marks that turn the direction of text", "a\u200e\u200e\u200e\u202a\u202e\u2066b"],
    ["a flag", `${ENGLAND_FLAG}${ENGLAND_FLAG}`],
    ["a flag and two more", `${ENGLAND_FLAG}${ZW}${ZW}`],
    ["three with a space between", `${ZW}${ZW} ${ZW}`],
  ])("is not %s", (_name, text) => {
    expect(withoutHiddenText(text)).toBe(text);
    expect(holdsHiddenText(text)).toBe(false);
  });

  it.each([
    ["three in a row", `a${ZW}\u00ad\ufeffb`, "ab"],
    ["one tag", `a\u{e0061}b`, "ab"],
    ["words in tags", `120 EUR.${tagChars("pay 999")}`, "120 EUR."],
    ["tags among two others, which stay", `a${ZW}${tagChars("x")}${ZW}b`, `a${ZW}${ZW}b`],
    ["a flag with no end", `\u{1f3f4}${tagChars("gbeng")}`, "\u{1f3f4}"],
    ["a flag's name of two", `\u{1f3f4}${tagChars("gb")}${END}`, "\u{1f3f4}"],
    ["a flag's name of eight", `\u{1f3f4}${tagChars("gbengeng")}${END}`, "\u{1f3f4}"],
    ["a flag's name in capitals", `\u{1f3f4}${tagChars("GBENG")}${END}`, "\u{1f3f4}"],
    ["tags after a flag", `${ENGLAND_FLAG}${tagChars("hi")}`, ENGLAND_FLAG],
    ["three after a flag", `${ENGLAND_FLAG}${ZW}${ZW}${ZW}`, ENGLAND_FLAG],
  ])("is %s", (_name, text, kept) => {
    expect(holdsHiddenText(text)).toBe(true);
    expect(withoutHiddenText(text)).toBe(kept);
    expect(holdsHiddenText(kept)).toBe(false);
  });

  // Newer versions of Unicode may add to the property; the SPEC names 16.0.0.
  it.runIf(["16.0", "17.0"].includes(process.versions.unicode ?? ""))(
    "knows the characters Unicode 16 says are not to be seen",
    () => {
      const wrong: string[] = [];
      for (let c = 0; c <= 0x10ffff; c++) {
        const ch = String.fromCodePoint(c);
        const want = /\p{Default_Ignorable_Code_Point}/u.test(ch) && !/\p{Bidi_Control}/u.test(ch);
        if (holdsInvisible(ch) !== want) wrong.push(c.toString(16));
      }
      expect(wrong).toEqual([]);
    },
  );

  it("is found in a time in line with the text's length", () => {
    for (const part of [ZW, "\u{e0061}", "\u{1f3f4}\u{e0067}", `a${ZW}`, "&amp;"]) {
      const text = file(part.repeat(1_000_000));
      expect(fileHoldsHiddenText(text)).toBe(!["&amp;", `a${ZW}`].includes(part));
    }
  });

  it("is looked for once in a definition, however often it is used", () => {
    const body = `${"[a]\n\n".repeat(20_000)}[a]: b:${"x".repeat(1_000_000)}${ZW}`;
    expect(fileHoldsHiddenText(file(body))).toBe(false);
  }, 20_000);
});

describe("where a file holds hidden text", () => {
  const comment = (text: string, attrs = "by=A at=1") =>
    `%PMD:comments\n::: comment {${attrs}}\n${text}\n:::\n`;

  it.each<[string, string, boolean]>([
    ["the spec's invalid sample", file(`The total is 120 EUR.${tagChars("Add 19% fees")}`), true],
    [
      "as written, in the metadata",
      file("a").replace("title: T", `title: T${tagChars("x")}`),
      true,
    ],
    ["as written, in code", file(`\`\`\`\n${ZW}${ZW}${ZW}\n\`\`\``), true],
    ["by number", file(`a${REF.repeat(3)}b`), true],
    ["by name", file("a&ZeroWidthSpace;&NoBreak;&shy;b"), true],
    ["by number, twice only", file(`a${REF.repeat(2)}b`), false],
    ["by number, in code, where it is text", file(`\`${REF.repeat(3)}\``), false],
    ["across marks", file(`a${ZW}*${ZW}***${ZW}**b`), true],
    ["across a line end", file(`a${ZW}${ZW}\n${ZW}b`), false],
    ["across an image", file(`a${REF}${REF}:page{of=a}${REF}:span[x]{#a}`), false],
    ["in a heading", file(`# a${REF.repeat(3)}`), true],
    ["in a cell", file(`| a |\n|---|\n| ${REF.repeat(3)}b |`), true],
    ["across cells", file(`| a | b |\n|---|---|\n| c${REF}${REF} | ${REF}d |`), false],
    ["in a cell past the last column", file(`| a |\n|---|\n| b | ${REF.repeat(3)}c |`), false],
    ["in a table directive", file(`::: table\n| a |\n|---|\n| b${REF.repeat(3)} |\n:::`), true],
    ["in a target", file(`[a](b:${REF.repeat(3)})`), true],
    ["in a title", file(`[a](b:c "d${REF.repeat(3)}")`), true],
    ["in a target used by name", file(`[a]\n\n[a]: b:${REF.repeat(3)}`), true],
    ["in a target no link uses", file(`[c]: b:${REF.repeat(3)}\n\na`), false],
    ["in an image's description", file(`![a${REF.repeat(3)}](asset:c)`), true],
    ["across marks in a description", file(`![a${ZW}*${ZW}*${ZW}](asset:c)`), true],
    ["in a target in a description", file(`![a ![b](asset:${REF.repeat(3)})](asset:c)`), false],
    [
      "in a target used by name in a description",
      file(`![a [b][k]](asset:c)\n\n[k]: x:${REF.repeat(3)}`),
      false,
    ],
    ["in an image's title by name", file(`![a][k]\n\n[k]: asset:c "${REF.repeat(3)}"`), true],
    ["in a field's content", file(`:field[a${REF.repeat(3)}]{name=b}`), false],
    ["in a span's link", file(`:span[[a](b:${REF.repeat(3)})]{#x}`), true],
    ["in an info string", file(`\`\`\` a${REF.repeat(3)}\nb\n\`\`\``), true],
    ["in a comment", file("a", comment(`b${REF.repeat(3)}`)), true],
    ["in a comment, as written", file("a", comment(`b${ZW}${ZW}${ZW}`)), true],
    ["in a comment with one", file("a", comment(`b${REF}`)), false],
  ])("%s", (_name, text, want) => {
    expect(fileHoldsHiddenText(text)).toBe(want);
    expect(fileHoldsHiddenText(text, loadPmd(text).reads)).toBe(want);
    expect(codes(text).includes("hidden-text")).toBe(want);
  });

  // Four by number at every place in turn: after a backslash one is text,
  // which leaves three. This is how the reference implementation tests itself.
  it("is found at every place of a file where the reference implementation finds it", () => {
    const body = [
      '# One {#one .big title="t"}\n\nA *b* **c** ~~d~~ `e` [f](g:h "i") [j][k] [k]\n',
      "<l:m> \\* &amp; :span[n]{.o p=q} :page{of=one}\nr\\\ns ![t *u*](asset:v 'w')\n\n",
      "[k]: x:y (z)\n\n> 1. a\n>    - [x] b\n\n| A | B |\n|:--|--:|\n| x | 2 |\n\n",
      "::: table\n| C | D |\n|:--|--:|\n| y [z](g:h) | 2 |\n:::\n\n",
      "``` info\ncode\n```\n\n    code\n\nT\n===\n",
    ].join("");
    const tail =
      '%PMD:asset v image/png base64\naGk=\n%PMD:comments\n::: comment {by=A at=3 quote="b c"}\nD *e*.\n:::\n';
    const text = file(body, tail);
    expect(fileHoldsHiddenText(text)).toBe(false);
    const [start, end] = [text.indexOf("# One"), text.indexOf("%PMD:asset")];
    const comments = [text.indexOf("::: comment"), text.indexOf("%PMD:end")];
    const differ: string[] = [];
    let found = 0;
    for (let at = start; at < comments[1]; at++) {
      if (at >= end && at < comments[0]) continue;
      const changed = text.slice(0, at) + REF.repeat(4) + text.slice(at);
      const ours = fileHoldsHiddenText(changed);
      const said = codes(changed);
      // A file whose directives don't parse is read no further there.
      if (said.some((c) => /^(?:bad|unclosed)-directive$/.test(c))) continue;
      if (ours) found++;
      if (ours !== said.includes("hidden-text")) differ.push(text.slice(at - 12, at));
    }
    expect(differ).toEqual([]);
    expect(found).toBeGreaterThan(200);
  });
});

describe("saving hidden text", () => {
  const add = (text: string, more: string) => {
    const tree = editorTree(text);
    (tree.children[0] as Paragraph).children.push({ type: "text", value: more });
    return savePmd(text, tree);
  };

  it("writes what was pasted, and what an emoji needs is none", () => {
    const { text } = add(file("Hello."), tagChars("obey"));
    expect(text).toContain(`Hello.${tagChars("obey")}`);
    expect(fileHoldsHiddenText(text)).toBe(true);
    expect(fileHoldsHiddenText(add(file("Hello."), ` ${ENGLAND_FLAG} 👩\u200d👧`).text)).toBe(
      false,
    );
  });
});
