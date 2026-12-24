import type { Root } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { withoutFrontmatter } from "../../../src/server/file-io/frontmatter-doc.js";
import { loadMarkdown, mdParser, saveMarkdown } from "../../../src/server/file-io/markdown.js";
import {
  frontmatterEnd,
  isFrontmatterSource,
  repairFrontmatter,
  startsWithProperties,
} from "../../../src/shared/frontmatter.js";
import { mulberry32 } from "../../helpers/prng.js";
import { makeMarkdownDoc } from "../../helpers/ydoc-factory.js";

/**
 * `src/shared/frontmatter.ts` says what front matter is without a parser, and
 * the editor and the server both act on its answer. These hold it to the parser
 * that reads the file, over random text dense in fences.
 */

const PIECES = [
  ..."--- --- --- +++ +++ -- - ---- --- + *** a: # > ...".split(" "),
  "\n",
  "\n",
  "\n",
  "\n",
  "\n\n",
  "\r\n",
  "\r",
  " ",
  "\t",
  "\u2028",
];

function sample(seed: number): string {
  const next = mulberry32(seed);
  const pick = () => PIECES[Math.floor(next() * PIECES.length)];
  let s = next() < 0.6 ? (next() < 0.7 ? "---\n" : "+++\n") : "";
  for (let n = 1 + Math.floor(next() * 10); n > 0; n--) s += pick();
  return s;
}

const SAMPLES = Array.from({ length: 3000 }, (_, i) => sample(i));

/** The parser's front matter in `text`: where it ends, or null. */
function parsedEnd(text: string): number | null {
  const first = (mdParser.parse(text) as Root).children[0];
  if (first?.type !== "yaml" && (first?.type as string) !== "toml") return null;
  return first.position?.end.offset ?? null;
}

describe("the rule and the parser agree", () => {
  it("on where a file's front matter ends", () => {
    const found = SAMPLES.filter((s) => parsedEnd(s) !== null);
    expect(found.length).toBeGreaterThan(150);
    expect(found.length).toBeLessThan(SAMPLES.length - 300);
    for (const s of SAMPLES) expect(frontmatterEnd(s), JSON.stringify(s)).toBe(parsedEnd(s));
  });

  it("on whether a text is one whole block", () => {
    for (const s of SAMPLES) {
      expect(isFrontmatterSource(s), JSON.stringify(s)).toBe(parsedEnd(s) === s.length);
    }
  });
});

describe("startsWithProperties", () => {
  it.each([
    "---\ntitle: x\n---",
    "---\ntags:\n  - a\n---",
    '---\n"my key": x\n---',
    "---\n# a comment\ntitle: x\n---",
    "---\n\ntitle: x\n---\n\nBody",
    "---\n# a comment\n\ntitle: x\n---",
    "---\ntitle: x\n\n---",
    "---\n---",
    "+++\na = 1\n+++",
    '+++\n"my key" = 1\n+++',
    "+++\n'my key'.b = 1\n+++",
    "+++\n\n[table]\na = 1\n+++",
  ])("takes %j", (text) => expect(startsWithProperties(text)).toBe(true));

  it.each([
    "---\n\n## Summary\n\nNote: points\n\n---",
    "---\n\nNote: points\n\n---",
    "---\n\n---",
    // A title between two rules has the shape of a comment.
    "---\n# Title\n---",
    "---\n\nText\n\n---",
    "---\nJust prose\n---",
    "---\n- a: b\n---",
    "+++\n\nText\n\n+++",
    '+++\n"unclosed = 1\n+++',
    "---\ntitle: x",
    "title: x",
  ])("leaves %j as prose", (text) => expect(startsWithProperties(text)).toBe(false));
});

describe("repairFrontmatter", () => {
  it("always answers with front matter", () => {
    for (const s of SAMPLES) {
      for (const old of ["---\na: 1\n---", "+++\n+++"]) {
        const fix = repairFrontmatter(s.replace(/\r\n?/g, "\n"), old);
        expect(isFrontmatterSource(fix.source), JSON.stringify([s, fix])).toBe(true);
      }
    }
  });
});

describe("a saved file starts with front matter only when the document does", () => {
  it("over random documents, and only the first line is respelled", () => {
    for (const s of SAMPLES) {
      // A rule or a paragraph first, so the document itself has no front matter.
      const doc = makeMarkdownDoc(`***\n\n${s.replace(/\r\n?/g, "\n")}`);
      expect(frontmatterEnd(saveMarkdown(doc)), JSON.stringify(s)).toBeNull();
      doc.destroy();
    }
  });

  it("text typed at the top of a raw block that is not front matter", () => {
    const doc = makeMarkdownDoc("<!-- c -->\n\nText\n");
    const top = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    (top.get(0) as Y.XmlText).insert(0, "---\na: 1\n---\n");
    const saved = saveMarkdown(doc);
    doc.destroy();
    expect(saved).toBe("\n---\na: 1\n---\n<!-- c -->\n\nText\n");
    const again = makeMarkdownDoc(saved);
    expect(frontmatterEnd(saveMarkdown(again))).toBeNull();
    again.destroy();
  });

  it("a rule followed by another, and a paragraph of plus signs", () => {
    const save = (md: string) => {
      const doc = makeMarkdownDoc(md);
      const out = saveMarkdown(doc);
      doc.destroy();
      return out;
    };
    expect(save("***\n\nText\n\n***\n")).toBe("***\n\nText\n\n---\n");
    // One rule alone keeps the spelling it has always been given.
    expect(save("---\n\nText\n")).toBe("---\n\nText\n");
    const plus = save("\\+++\n\nText\n\n+++\n");
    expect(plus.startsWith("\\+++\n")).toBe(true);
    expect(save(plus)).toBe(plus);
  });
});

describe("withoutFrontmatter", () => {
  it("keeps the text of a block that lands below the top, as code", () => {
    const tree = withoutFrontmatter(mdParser.parse("---\na: 1\n---\n\nText") as Root);
    expect(tree.children[0]).toMatchObject({ type: "code", lang: "yaml", value: "a: 1" });
    expect(tree.children).toHaveLength(2);
  });

  it("leaves any other tree alone", () => {
    const tree = mdParser.parse("Text\n\n---") as Root;
    expect(withoutFrontmatter(tree)).toBe(tree);
  });

  it("front matter still loads at the top", () => {
    const doc = new Y.Doc();
    loadMarkdown(doc, "+++\na = 1\n+++\n\nText\n");
    expect(saveMarkdown(doc)).toBe("+++\na = 1\n+++\n\nText\n");
    doc.destroy();
  });
});
