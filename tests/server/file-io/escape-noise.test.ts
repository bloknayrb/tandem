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
} from "../../../src/server/file-io/markdown.js";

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

  it("an open bracket before a bare mail address does not unlink it", () => {
    save("\\[me@x.yz\n");
  });
});

it("a backslash in a web address is not doubled on every save", () => {
  const once = save("https://x.y/?a\\#b\n");
  expect(save(once)).toBe(once);
});

it.each(["[", "*", "_", "&", "#", "a_ ", "] ", "\\\\"])(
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

it("a file's labels are not gone through again for every footnote", () => {
  const source = Array.from({ length: 6_000 }, (_, i) => `x[^${i}]\n\n[^${i}]: note\n`).join("\n");
  const tree = mdParser.parse(source) as MarkdownRoot;
  // The best of three, so one pause of a busy machine does not decide it.
  const time = (olderSource: boolean): number =>
    Math.min(
      ...[1, 2, 3].map(() => {
        const from = performance.now();
        loadMarkdownTree(new Y.Doc(), source, tree, { olderSource });
        return performance.now() - from;
      }),
    );
  // The older source knows no labels, so it is this machine's own yardstick. When
  // each footnote copied them all the load took about ten times as long.
  expect(time(false)).toBeLessThan(5 * time(true));
}, 60_000);
