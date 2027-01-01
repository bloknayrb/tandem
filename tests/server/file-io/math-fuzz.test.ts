import type { Root } from "mdast";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import {
  FRONTMATTER_FLAVOURS,
  mdParser,
  saveMarkdown,
} from "../../../src/server/file-io/markdown.js";
import {
  noteSeparators,
  stripPositionsAndMeasureDepth,
} from "../../../src/server/file-io/md-tree.js";
import { extractText } from "../../../src/server/mcp/document-model.js";
import { mulberry32 } from "../../helpers/prng.js";
import { makeMarkdownDoc } from "../../helpers/ydoc-factory.js";

/**
 * Two properties over random Markdown dense in dollars:
 *  - math changes nothing where there is none: with every formula reading as
 *    prose, the tree is the one the plain parser gives;
 *  - a save is settled: saving what was saved gives the same bytes and text.
 */

const plain = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, FRONTMATTER_FLAVOURS)
  .use(remarkGfm)
  .freeze();

const PIECES = [
  ..."$ $ $ $$ $$ a x_1 5 \\ \\$ \\, \\{ \\| * ** _ ` ~~ [ ](u) ] | # > - = + % { } , . word".split(
    " ",
  ),
  " ",
  " ",
  " ",
  "\n",
  "\n",
  "\n\n",
  "\n> ",
  "\n- ",
  "\n  ",
  "\n$$\n",
  "\n| a | b |\n| - | - |\n| ",
];

function sample(seed: number): string {
  const next = mulberry32(seed);
  const n = 2 + Math.floor(next() * 24);
  let s = "";
  for (let i = 0; i < n; i++) s += PIECES[Math.floor(next() * PIECES.length)];
  return s;
}

const settled = (tree: Root): string => {
  stripPositionsAndMeasureDepth(tree);
  return JSON.stringify(tree);
};

function save(markdown: string): { out: string; text: string } {
  const doc = makeMarkdownDoc(markdown);
  return { out: saveMarkdown(doc), text: extractText(doc) };
}

/** Seeds in one test. A slow Windows runner takes about 5 ms a seed, against a 15 s limit. */
const BLOCK = 1000;
const blocks = (seeds: number) =>
  Array.from(
    { length: Math.ceil(seeds / BLOCK) },
    (_, i) => [i * BLOCK, Math.min((i + 1) * BLOCK, seeds)] as const,
  );

describe("math fuzz", () => {
  it.each(blocks(6000))(
    "reads a document whose dollars never close exactly as before (seeds %i to %i)",
    (start, end) => {
      for (let seed = start; seed < end; seed++) {
        // Escaping nothing and closing nothing: a digit after every dollar run refuses each closer,
        // and three dollars open no block.
        const source = sample(seed)
          .replaceAll("\\$", "")
          .replace(/\$+/g, (r) => (r.length > 1 ? "$$$" : "$5"));
        if (/\$5[^$]*\$(?!5)/.test(source)) continue;
        const before = plain.parse(source) as Root;
        noteSeparators(before, source);
        expect(settled(mdParser.parse(source, { evenTables: false })), `seed ${seed}`).toBe(
          settled(before),
        );
      }
    },
  );

  it.each(blocks(4000))(
    "settles: later saves lose nothing and stop changing the file (seeds %i to %i)",
    (start, end) => {
      // A `$$` pair a quote or list held only by lazy continuation becomes a block
      // once the save has written the container's prefix on every line, and a raw
      // `\\$` shows its backslash. So the second save may move blank lines, prefixes
      // and those signs, never anything else; the third changes nothing at all.
      const bare = (s: string) => s.replace(/[\s>$\\]/g, "");
      const bad: string[] = [];
      let math = 0;
      for (let seed = start; seed < end; seed++) {
        const source = sample(seed);
        const first = save(source);
        const second = save(first.out);
        if (first.out.includes("$")) math++;
        if (first.out === second.out && first.text === second.text) continue;
        if (
          bare(first.out) !== bare(second.out) ||
          bare(first.text) !== bare(second.text) ||
          save(second.out).out !== second.out
        ) {
          // Not math's doing if the same text without its dollars is unsettled too.
          const other = save(source.replaceAll("$", "D"));
          if (save(other.out).out === other.out)
            bad.push(`${seed}: ${JSON.stringify([source, first.out, second.out])}`);
        }
      }
      expect(math).toBeGreaterThan(BLOCK / 2);
      expect(bad).toEqual([]);
    },
  );

  it.each(blocks(5000))(
    "gives a typed line of dollars and backslashes back as it was (seeds %i to %i)",
    (start, end) => {
      const signs = ["$", "$", "\\", "x", " ", "5", "y"];
      for (let seed = start; seed < end; seed++) {
        const next = mulberry32(seed);
        const pick = () => signs[Math.floor(next() * signs.length)];
        const middle = Array.from({ length: 3 + Math.floor(next() * 10) }, pick).join("");
        const text = `a${middle.replace(/ +/g, " ")}b`;
        const doc = makeMarkdownDoc("a");
        const paragraph = doc.getXmlFragment("default").get(0) as Y.XmlElement;
        (paragraph.get(0) as Y.XmlText).insert(1, text.slice(1));
        const out = saveMarkdown(doc);
        expect(extractText(makeMarkdownDoc(out)), `seed ${seed}: ${out}`).toBe(text);
      }
    },
  );
});
