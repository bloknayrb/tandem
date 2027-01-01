/**
 * Backslashes a save adds (`src/server/file-io/escape-noise.ts`). "Freed" rows
 * are written as typed; "kept" rows are ones where the bare character would
 * read as something else. Every row also asserts that the saved file opens as
 * the same document: a wrong file is stable under a second save, so checking
 * only that would pass.
 */

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  loadMarkdown,
  loadMarkdownTree,
  type MarkdownRoot,
  mdParser,
  saveMarkdown,
  type Writer,
} from "../../../src/server/file-io/markdown.js";
import { appendMdast } from "../../../src/server/file-io/mdast-ydoc.js";
import { RAW_MARKDOWN_MARK } from "../../../src/shared/constants.js";

const open = (source: string): Y.Doc => {
  const doc = new Y.Doc();
  loadMarkdown(doc, source);
  return doc;
};
const content = (doc: Y.Doc): string => doc.getXmlFragment("default").toString();

/** Save `source`, check the result opens as the same document, and return it. */
function save(source: string): string {
  const doc = open(source);
  const saved = saveMarkdown(doc);
  expect(content(open(saved))).toBe(content(doc));
  return saved;
}

describe("a save adds no backslash that changes nothing", () => {
  it.each([
    "Alt+] and Alt+[ step between them.\n",
    "[REAL: verified against `code` and **bold**] done\n",
    "[a **b**]\\(u)\n",
    "See [[Note]], [[a|b]] and ![[image.png]]\n",
    "#123 is fixed\n",
    "- #123 is fixed\n- ####### seven\n",
    "C&C and AT&T\n",
    "[![b](https://x.y/b.svg?style=social&label=Follow)](https://x.y/?a=1&b=2)\n",
    "2 * 3 * 4 and a _ b\n",
    "the tandem_* tools, snake_case and mcp__name\n",
    "_shared.ts is next to it\n",
    "the .claude* files\n",
    "x[^1]\n\n[^1]: see [REAL] ok\n\n[a]: /u\n",
    // Links and pictures of note apps, whatever else the file or the line holds.
    "See [[Note]], [[a|b]], [[N#^id]] and ![[image.png]]\n\n[a]: /u\n",
    "- [ ] [[Note]]\n- [[some_note]] x[^1]\n\n[^1]: see [[Note]] and ![[image.png]]\n",
    "So $x$ and [[Note]], not $[y]$ [[a $z$ b]]\n",
    "[[Note]]: text\n",
    "| a |\n| - |\n| [[Note\\|b]] ![[p.png\\|100]] |\n\n[a]: /u\n",
    "C:\\\\[[Note]]\n\n[a]: /u\n",
    // Highlights. `=` underlines a heading only when it has the line to itself.
    "==marked== text\nand\n==**more** of it==\n",
    "> ==marked==\n\n- ==marked==\n- = 5\n",
    "x[^1]\n\n[^1]: ==marked== text\n",
  ])("%j", (source) => {
    expect(save(source)).toBe(source);
  });
});

describe("a backslash that is needed stays", () => {
  it.each([
    // Links, references and definitions.
    "\\[a `b`]: c\n",
    "\\[a **b**] c\n\n[a **b**]: /u\n",
    "\\[ $a]: b$\n",
    "- > \\[b: $a]: b$\n",
    "[a]\\[ x\n\n[a]: /u\n",
    "[a \\[ b](u)\n",
    "\\[b][a]\n\n[a]: /u\n",
    // After a reference, `[b]` would be read as its label.
    "[a]\\[b] x\n\n[a]: /u\n",
    "[^1]\\[b] x\n\n[^1]: n\n",
    // A footnote's text, kept as source: the definition is elsewhere in the file.
    "x[^1]\n\n[^1]: see \\[a]\n\n[a]: /u\n",
    "x[^1]\n\n[^1]: see \\[^2]\n\n[^2]: b\n",
    "x[^1]\n\n[^1]: see [a]\\[b]\n\n[a]: /u\n",
    // Double brackets round a label that is one, or before what makes them a link.
    "\\[[a]] x[^1]\n\n[a]: /u\n\n[^1]: \\[\\[a]]\n",
    "[[a]]\\(u)\n",
    "[b]\\[[c]]\n\n[b]: /u\n",
    // Heading underlines.
    "a\n\\=\n",
    "a\n\\==\nb\n",
    "> a\n> \\===\n",
    // Task boxes: the first four lost their backslash before this module.
    "- \\[x] foo\n",
    "- \\[X] foo\n",
    "- \\[ ] foo\n",
    "1. \\[x] foo\n",
    "- [a]: /u\n  \\[x] foo\n",
    // Headings, bullets and rules.
    "\\# foo\n",
    "\\#\tfoo\n",
    "\\#\n\\# foo\n",
    "\\+\n\\+ foo\n",
    "\\* foo\n",
    "\\_\\_\\_\n",
    // Emphasis.
    "\\*foo\\*\n",
    "\\_foo\\_\n",
    "**a**\\*\n",
    // Character references.
    "\\&copy; \\&frac12; \\&#39; \\&#x27;\n",
  ])("%j", (source) => {
    expect(save(source)).toBe(source);
  });

  it("a run of underscores inside a word is freed whole or not at all", () => {
    // `a\__b` leaves the second one behind punctuation, where it can open emphasis.
    expect(save("mcp\\_\\_tandem and tandem_ x\n")).toBe("mcp__tandem and tandem_ x\n");
  });

  it("one file's definitions are forgotten when the next is opened", () => {
    save("[a] x\n\n[a]: /u\n");
    expect(save("x[^1]\n\n[^1]: see [a]\n")).toBe("x[^1]\n\n[^1]: see [a]\n");
  });

  it("a definition nested in a footnote still counts", () => {
    const saved = save("\\[a] x[^1]\n\n[^1]: note\n\n    [a]: /u\n");
    expect(saved.startsWith("\\[a] x")).toBe(true);
  });

  it("labels are compared the way micromark compares them", () => {
    expect(save("\\[ß] x\n\n[SS]: /u\n").startsWith("\\[ß]")).toBe(true);
  });

  it.each([
    // Written `[a_b]:`, which `[a_b]` in the footnote would then be a link to.
    ["[a\\_b]: /u", "\\[[a_b]]"],
    ["[a\\*b]: /u", "\\[[a*b]]"],
    ["[a&amp;b]: /u", "\\[[a&b]]"],
    ["[a&amp;b]: /u", "\\[a&b]"],
  ])("a label is compared as its definition will be written: %j", (definition, text) => {
    save(`x[^1]\n\n[^1]: see ${text}\n\n${definition}\n`);
  });

  it.each([
    ["[a]: /u", "\\[[a]]"],
    ["[a]: /u", "\\[a]"],
    ["y[^2]\n\n[^2]: n\n\n    [a]: /u", "\\[[a]]"],
  ])("a footnote added to an open file sees its definitions: %j", (definition, text) => {
    const doc = open(`x\n\n${definition}\n`);
    appendMdast(doc, mdParser.parse(`z[^1]\n\n[^1]: see ${text}\n`) as MarkdownRoot);
    const saved = saveMarkdown(doc);
    expect(saved).toContain("[^1]: see \\[");
    expect(content(open(saved))).toBe(content(doc));
  });

  it("a footnote added to an open file keeps the links to notes in it", () => {
    const doc = open("x\n\n[a]: /u\n");
    appendMdast(doc, mdParser.parse("z[^1]\n\n[^1]: see [[Note]]\n") as MarkdownRoot);
    expect(saveMarkdown(doc)).toContain("[^1]: see [[Note]]");
  });

  it("an equals sign before raw source that may go on with the line", () => {
    const doc = open("x\ny\n");
    const text = (doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.delete(2, 1);
    text.insert(2, "=");
    text.insert(3, "=", { [RAW_MARKDOWN_MARK]: {} });
    const saved = saveMarkdown(doc);
    expect(content(open(saved))).not.toContain("<heading");
  });

  it("an open bracket before a bare mail address does not unlink it", () => {
    save("\\[me@x.yz\n");
  });
});

it("random text with brackets and equals signs opens as it was saved", () => {
  const pieces = [
    ..."[[ ]] [[Note]] ![[p.png]] [[a_b]] \\[[a]] \\[\\[a]] [a] \\[ [ ] (u) ( == = \\= ==h==".split(
      " ",
    ),
    ..."**b** `c` $x$ \\\\ x a_b : ]: a&b [l](u) [^1] ^ | \\|".split(" "),
    " ",
    "\ny ",
    "\n==h== ",
    "\n\\==\nz",
  ];
  const definitions = [
    "[a]: /u",
    "[a\\_b]: /u",
    "[^1]: see [[Note]] ==x",
    "[^1]: ==h== \\[[a_b]] \\[[a]]",
    "[Note]: /u",
  ];
  let state = 7;
  const random = (below: number): number => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const pick = (from: string[]): string => from[random(from.length)];
  for (let i = 0; i < 3_000; i++) {
    let source = `w ${Array.from({ length: 1 + random(8) }, () => pick(pieces)).join("")}`;
    while (random(5) < 3) source += `\n\n${pick(definitions)}`;
    const doc = open(`${source}\n`);
    const saved = saveMarkdown(doc);
    expect(content(open(saved)), JSON.stringify(source)).toBe(content(doc));
  }
}, 60_000);

it("a backslash in a web address is not doubled on every save", () => {
  const once = save("https://x.y/?a\\#b\n");
  expect(save(once)).toBe(once);
});

it.each(["[", "[[", "[[_", "\n=", "*", "_", "&", "#", "a_ ", "] ", "\\\\"])(
  "stays quick on 16K of %j",
  (piece) => {
    const doc = open("start\n");
    const text = (doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.insert(5, ` a${piece.repeat(16_000)}b`);
    const from = performance.now();
    saveMarkdown(doc);
    expect(performance.now() - from).toBeLessThan(5_000);
  },
  20_000,
);

it("stays quick on a raw block of 16K escaped brackets", () => {
  const doc = open(`x\n\n<div>\n${"[\\[".repeat(16_000)}\n</div>\n`);
  const from = performance.now();
  saveMarkdown(doc);
  const took = performance.now() - from;
  expect(took).toBeLessThan(5_000);
}, 20_000);

it("a file's labels are not gone through again for every footnote", () => {
  const source = Array.from({ length: 6_000 }, (_, i) => `x[^${i}]\n\n[^${i}]: note\n`).join("\n");
  const tree = mdParser.parse(source) as MarkdownRoot;
  // The best of three, so one pause of a busy machine does not decide it.
  const time = (as: Writer): number =>
    Math.min(
      ...[1, 2, 3].map(() => {
        const from = performance.now();
        loadMarkdownTree(new Y.Doc(), source, tree, { as });
        return performance.now() - from;
      }),
    );
  // The older source knows no labels, so it is this machine's own yardstick. When
  // each footnote copied them all the load took about ten times as long.
  expect(time("now")).toBeLessThan(5 * time("1.2.1"));
}, 60_000);
