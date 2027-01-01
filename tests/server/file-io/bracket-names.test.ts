/**
 * Saves that changed the text of a file nobody edited: the name in a
 * `[[logo@2x.png]]` (`src/server/file-io/bracket-names.ts`), a bar in a table
 * cell, and a few rarer ones. Every row also opens the saved file again, because
 * several of these grew by a few characters on each save.
 */

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  loadMarkdown,
  loadMarkdownTree,
  mdParser,
  saveMarkdown,
  type Writer,
} from "../../../src/server/file-io/markdown.js";
import { expectWithinMs } from "../../helpers/timing.js";

const open = (source: string): Y.Doc => {
  const doc = new Y.Doc();
  loadMarkdown(doc, source);
  return doc;
};
const content = (doc: Y.Doc): string => doc.getXmlFragment("default").toString();

/** Save `source`, check that the result opens as the same document and is saved alike, and return it. */
function save(source: string): string {
  const doc = open(source);
  const saved = saveMarkdown(doc);
  const again = open(saved);
  expect(content(again)).toBe(content(doc));
  expect(saveMarkdown(again)).toBe(saved);
  return saved;
}

const S = String.raw;
const cell = (text: string): string => `| a | b |\n| - | - |\n| ${text} | z |\n`;

describe("a save leaves the file as it is", () => {
  it.each([
    // A bar in a cell, in each thing that is kept as its source.
    ["a picture with a size", cell(S`![alt\|100](p.png)`)],
    ["a picture's title", cell(S`![alt](p.png "x\|y")`)],
    ["a picture by reference", `${cell(S`![alt\|100][r]`)}\n[r]: /u\n`],
    ["a link by reference", `${cell(S`[a\|b][r]`)}\n[r]: /u\n`],
    ["a tag", cell(S`<b title="a\|b">x</b>`)],
    ["a bar after a backslash", cell(S`![a\\\|b](p.png)`)],
    ["a bar outside a table", "A ![alt|100](p.png) b\n"],
    // A name that reads as an address.
    ["a picture's file name", "![[logo@2x.png]] and [[logo@2x.png|100]]\n"],
    ["an address among other words", "[[mail bob@example.com today]]\n"],
    ["two in one name", "[[a@b.example and c@d.example]]\n"],
    ["a web name", "See [[www.example.com]] and [[www.example.com/a]]b.\n"],
    ["one in a cell", cell(S`![[logo@2x.png\|100]] [[www.example.com\|site]]`)],
    ["one in a heading, a list and bold", "# [[a@b.example]]\n\n- **[[a@b.example]]**\n"],
    ["one in a footnote", "x[^1]\n\n[^1]: see [[logo@2x.png]] and [[www.example.com]]\n"],
    ["one with a formula", "[[$x$ logo@2x.png]] and $y$\n"],
    ["backslashes that are text", `${S`[[\\.a\\@b]]`}\n`],
    // A footnote's mark or another name beside it.
    ["a footnote after a name", "[[Smith 2020]][^1] [[Smith_2020]][^1]\n\n[^1]: n\n"],
    ["a footnote before a name", "See[^1][[Note]]\n\n[^1]: n [[Smith]][^1]\n"],
    ["names side by side", "[[Note]][[Other]]\n\n[a]: /u\n"],
    // Others that changed.
    ["an address angle brackets cannot hold", "Write bob@example.com_x or photo@2x.png_old\n"],
    ["a formula in a picture's text", `${S`t ![$\{a\}$](p.png) and ![$\{a\}$][r]`}\n\n[r]: /u\n`],
    ["tildes that are text", `${S`a \~b\~ c`}\n`],
    ["tildes beside bold and links", "**~5 min** and **~10 min**, takes ~**5** or *~6* h\n"],
    ["tildes in links and brackets", "[~5](/u) and [~6](/u), about ~5% (**~6%**)\n"],
    ["an exclamation mark before an odd address", `${S`wow\![a_@b.ex_c](mailto:a_@b.ex_c) hi`}\n`],
    [
      "a web address with a bar in a cell",
      cell(S`[https://b.example/?q=a\|b](https://b.example/?q=a\|b)`),
    ],
    ["tildes around an odd address", `${S`x\~a@b.ex_c y\~ z`}\n`],
    ["an odd address after a colon", "Mail:bob@example.com_x\n"],
    ["a name in capitals", "[[WWW. & notes]] and [[WWW.example.com & b]]\n"],
    ["a formula beside its own stand-in", '![$x$](p.png "\u28ff0\u28ff \u28ff1\u28ff") b\n'],
    ["tildes with nothing to strike", "~5 to ~6, ~4500–~5000, ~/x and a ~\n"],
    ["a backslash before an at sign", `${S`a\\@b`}\n`],
  ])("%s", (_, source) => {
    expect(save(source)).toBe(source);
  });
});

describe("what the brackets do not make a name of is left alone", () => {
  it.each([
    ["an address on its own", "a@b.example\n", "<a@b.example>\n"],
    ["a web address", "[[https://b.example/c_d]]\n", "[[<https://b.example/c_d>]]\n"],
    ["a link with words of its own", "[[ [x](mailto:a@b.example) ]]\n", undefined],
    ["a link that starts before the name", "www.example.com/[[x]]\n", undefined],
    ["a link's own brackets", "[[x](/u)]\n", undefined],
    ["a reference", "[[a@b.example]]\n\n[a@b.example]: /u\n", undefined],
    ["a footnote's mark", "[[^1]]\n\n[^1]: n\n", undefined],
    ["bold in a name", "[[**Note**]]\n", undefined],
  ])("%s", (_, source, saved) => {
    const links = (doc: Y.Doc): number => content(doc).split("<link").length;
    const doc = open(source);
    const before = new Y.Doc();
    loadMarkdownTree(before, source, mdParser.parse(source), { as: "1.6.1" });
    expect(links(doc)).toBe(links(before));
    const written = save(source);
    if (saved !== undefined) expect(written).toBe(saved);
  });
});

it("a bare web address with a bar in a cell keeps its row", () => {
  const url = S`https://b.example/?q=a\|b`;
  // In brackets it is found only once the table has read the bar.
  expect(save(cell(`[see ${url}]`))).toContain(`[${url}](${url})`);
  expect(save(cell(`see ${url}`))).toBe(cell(`see <${url}>`));
});

it("a file an earlier version damaged comes right", () => {
  const damaged = S`\[\[<logo@2x.png>]] and [[[www.example.com](http://www.example.com)]]`;
  expect(save(`${damaged}\n`)).toBe("[[logo@2x.png]] and [[www.example.com]]\n");
});

it("a link the editor made in a name is written as the name", () => {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  doc.getXmlFragment("default").insert(0, [paragraph]);
  paragraph.insert(0, [text]);
  text.insert(0, "see ![[", {});
  text.insert(text.length, "logo@2x.png", { link: { href: "mailto:logo@2x.png" } });
  text.insert(text.length, "|100]] and ", { link: null });
  text.insert(text.length, "a_@b.example_c", { link: { href: "mailto:a_@b.example_c" } });
  const before = content(doc);
  const saved = saveMarkdown(doc);
  expect(saved).toBe(`see ![[logo@2x.png|100]] and [a_@b.example_c](mailto:a_@b.example_c)\n`);
  // The save does not touch the open document.
  expect(content(doc)).toBe(before);
  expect(saveMarkdown(open(saved))).toBe(saved);
});

it.each([
  ["_x", S`[a@b.ex_c](mailto:a@b.ex_c)_x`],
  [".d", "[a@b.ex_c](mailto:a@b.ex_c).d"],
  [". D", "a@b.ex_c. D"],
  ["", "a@b.ex_c"],
])("an odd address the editor linked, before %j, takes nothing more in", (after, expected) => {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  doc.getXmlFragment("default").insert(0, [paragraph]);
  paragraph.insert(0, [text]);
  text.insert(0, "w ", {});
  text.insert(2, "a@b.ex_c", { link: { href: "mailto:a@b.ex_c" } });
  text.insert(text.length, after, { link: null });
  const saved = saveMarkdown(doc);
  expect(saved).toBe(`w ${expected}\n`);
  expect(saveMarkdown(open(saved))).toBe(saved);
});

it("two odd addresses side by side stay two links", () => {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  doc.getXmlFragment("default").insert(0, [paragraph]);
  paragraph.insert(0, [text]);
  text.insert(0, "a@b.ex_c", { link: { href: "mailto:a@b.ex_c" } });
  text.insert(8, "d@e.ex_f", { link: { href: "mailto:d@e.ex_f" } });
  expect(content(open(saveMarkdown(doc)))).toBe(content(doc));
});

it("an odd address after an escaped mailto: does not take it in", () => {
  expect(save(`${S`mailto\:a@b.ex_c`}\n`)).toContain("[a@b.ex_c](mailto:a@b.ex_c)");
});

it("a name that is a defined label does not become a link", () => {
  const source = S`\[\[a@b.example]]`;
  const doc = open(`${source}\n\n[a@b.example]: /u\n`);
  const again = open(saveMarkdown(doc));
  expect(content(again)).toBe(content(doc));
});

it("a label before a link written in full stays text", () => {
  const source = `${S`\[x][a_@b.ex_c](mailto:a_@b.ex_c)`}\n\n[a_@b.ex_c]: /u\n`;
  expect(save(source)).toBe(source);
});

it("an older version's reading still has what it wrote", () => {
  const source = "x[^1]\n\n[^1]: [[a@b.example]] [[N]][^1] *see \\[N]*[^1] *or [[N]]*[^1]\n";
  const reading = (as: Writer): string => {
    const doc = new Y.Doc();
    loadMarkdownTree(doc, source, mdParser.parse(source), { as });
    return content(doc);
  };
  expect(reading("1.6.1")).toContain(
    "[^1]: \\[\\[<a@b.example>]] \\[[N]][^1] *see [N]*[^1] *or [[N]]*[^1]",
  );
  expect(reading("now")).toContain("[^1]: [[a@b.example]] [[N]][^1] *see [N]*[^1] *or [[N]]*[^1]");
});

describe("random names", () => {
  let seed = 7;
  const pick = <T>(from: readonly T[]): T => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return from[(seed >> 8) % from.length];
  };
  const BOTH = [..."ab@.:|#^ -&$<", "a@b.example", "a@b.ex_c", "\\_", "\\\\"];
  // Apart, because a mark that crosses a web address takes more than one save to settle.
  const ALPHABETS = [
    [...BOTH, "_", "*", "~"],
    [...BOTH, "www.a.example"],
  ];
  const name = (): string => {
    const parts = pick(ALPHABETS);
    return Array.from({ length: 1 + pick([0, 1, 2, 3, 4]) }, () => pick(parts)).join("");
  };
  const line = (): string =>
    Array.from({ length: 3 }, () => `${pick(["", "!", "a ", "[^1]"])}[[${name()}]]`).join(
      pick(["", " ", ": "]),
    );

  it("are stable once saved, in text, a cell and a footnote", () => {
    for (let i = 0; i < 600; i++) {
      const text = line();
      const inCell = text.replace(/(?<!\\)((?:\\\\)*)\|/g, "$1\\|");
      const source = pick([`${text}\n`, cell(inCell), `x[^1]\n\n[^1]: ${text}\n`]);
      const saved = saveMarkdown(open(source));
      const again = saveMarkdown(open(saved));
      expect(again, source).toBe(saved);
    }
  });
});

it("long runs of brackets and tildes do not hang a save", () => {
  for (const unit of ["[[", "[[a@b.example", "[[a@b.example]] ", "~a~ ", "\\~a"]) {
    const started = performance.now();
    save(`${unit.repeat(2_000)}\n`);
    expectWithinMs(performance.now() - started, 10_000, `no hang on ${unit}`);
  }
});

it("thousands of odd addresses in one paragraph do not hang a save", () => {
  const timed = (count: number): number => {
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    doc.getXmlFragment("default").insert(0, [paragraph]);
    paragraph.insert(0, [text]);
    const link = { href: "mailto:a@b.ex_c" };
    const pair = [
      { insert: "a@b.ex_c", attributes: { link } },
      { insert: " ", attributes: { link: null } },
    ];
    text.applyDelta(Array.from({ length: count }, () => pair).flat());
    const started = performance.now();
    saveMarkdown(doc);
    return performance.now() - started;
  };
  expectWithinMs(timed(20_000), 10_000, "a save that does not grow with the square");
});

it.each([
  ["an escaped dollar", S`[[\$x\$ a@b.example]]`, S`\[\[\$x$ <a@b.example>]]`],
  ["italics", "[[*draft* a@b.example]]", S`\[\[*draft* <a@b.example>]]`],
])("known limit: a name with %s in it is still rewritten, once", (_, source, written) => {
  expect(save(`${source}\n`)).toBe(`${written}\n`);
  expect(save(`${written}\n`)).toBe(`${written}\n`);
});
