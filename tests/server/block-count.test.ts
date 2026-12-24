/**
 * The pre-parse block count is a LOWER bound (#1982): it must never exceed the
 * elements the real adapters build, or the fast-fail would refuse a document
 * whose state fits. Each case runs through the real adapter and compares.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  MIN_STATE_BYTES_PER_BLOCK,
  minimumMarkdownBlocks,
  minimumStateBytes,
} from "../../src/server/documents/block-count.js";
import { getAdapter, type Prepared } from "../../src/server/file-io/index.js";
import { withInternal } from "../../src/shared/origins.js";

/** Through the adapter's real `parse` for md: since #2610 it carries the tree. */
async function populate(given: Prepared): Promise<Y.Doc> {
  const prepared = given.format === "md" ? await getAdapter("md").parse(given.content) : given;
  const doc = new Y.Doc();
  withInternal(doc, () => getAdapter(prepared.format === "md" ? "md" : "txt").apply(doc, prepared));
  return doc;
}

function countElements(node: Y.XmlFragment | Y.XmlElement): number {
  let n = 0;
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlElement) n += 1 + countElements(child);
  }
  return n;
}

const md = (content: string): Prepared => ({ format: "md", content, tree: null, issues: [] });
const txt = (content: string): Prepared => ({ format: "other", content, issues: [] });

const MARKDOWN_CASES: Record<string, string> = {
  paragraphs: "x\n\n".repeat(50),
  softBreaks: "a\nb\nc\n\nd\ne\n",
  bullets: "- x\n".repeat(30),
  looseBullets: "- a\n\n- b\n\n  continued\n\n- c\n",
  ordered: "1. a\n2. b\n3. c\n\n7. d\n8. e\n",
  orderedLazy: "text\n2. not an item\n3. nor this\n",
  mixedDelimiters: "1. a\n2) b\n",
  tasks: "- [ ] x\n".repeat(20),
  headings: "# a\n## b\nplain\n### c\n",
  setext: "Title\n=====\n\nSub\n---\n\nbody\n- - -\n",
  thematic: "---\n\n***\n\n___\n\n* * *\n",
  fenceWithBlanks: "```\n\n\nx\n\n- y\n\n# z\n```\n\nafter\n",
  tildeFence: "~~~~\n```\n\nx\n\n```\n~~~~\n\nafter\n",
  unclosedFence: "```\n\na\n\nb\n\nc\n",
  fenceInList: "- item\n\n  ```\n\n  - not\n\n  ```\n\nout\n",
  fenceAfterMarker: "- ```\n\n  x\n\n  - y\n  ```\n",
  indentedCode: "    a\n\n    b\n\n\tc\n\nafter\n",
  htmlComment: "<!--\n\n- a\n\n# b\n\n-->\n\nafter\n",
  htmlBlock: "<div>\n- a\n- b\n</div>\n\nafter\n",
  htmlScript: "<script>\n\nx\n\n- y\n</script>\n\nz\n",
  inlineHtmlComment: "<!-- one line -->\n\nnext\n",
  frontMatter: "---\ntitle: x\n\nlist:\n\n- a\n- b\n---\n\nbody\n",
  tomlFrontMatter: "+++\na = 1\n\nb = 2\n+++\n\nbody\n",
  table: "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n\nafter\n",
  tableAfterParagraph: "text\n| a | b |\n| - | - |\n| 1 | 2 |\n",
  notATable: "| a | b |\n| - |\nrow\nrow\n",
  definitions: "[a]: http://x\n[b]: http://y\n\n[^1]: note\n\n    more\n",
  blockquote: "> a\n>\n> b\n\n> c\n",
  quotedFence: "> ```\n\n> x\n\n> - y\n> ```\n",
  orderedFence: "1. a\n\n   ```\n\n   2. b\n\n   ```\n",
  spanLine: "<span>\n\n- a\n",
  tableInList: "- a\n\n  | x | y |\n  | - | - |\n  | 1 | 2 |\n",
  headingHeader: "# a | b\n-|-\nrow\nrow\n",
  crlf: "a\r\n\r\nb\r\n\r\n- c\r\n",
  loneCr: "a\r\rb\r\r",
  empty: "",
  blankOnly: "\n\n\n",
  // #2621 review: shapes a container hides that a line-by-line scan can miss.
  listFenceClosedAtCol0: "- ```\ncode\n```\n".concat("- x\n".repeat(10)),
  quotedCloserInFence: "```\n> ```\n".concat("- x\n".repeat(10), "```\n"),
  lazyTable: "> a | b\n-|-\n".concat("|1|2|\n".repeat(10)),
  indentedFenceInItem: "- a\n\n  ```\n  code\n```\n".concat("- x\n".repeat(10)),
  listFenceBlankCol0: "- ```\nx\n```\n\n".concat("- a\n".repeat(10)),
  listHtmlComment: "- <!--\n  - a\n  - b\n  - c\n  -->\n",
  quoteHtmlComment: "> <!--\n> - a\n>\n- b\n",
  instructionOpener: "<?>\n- a\n- b\n?>\n",
  tableThenBreak: "| a |\n| - |\n- - -\n| 1 |\n| 2 |\n",
  tableThenQuote: "| a |\n| - |\n> q\n| 1 |\n| 2 |\n",
  tableThenComment: "| a |\n| - |\n<!-- c -->\n| 1 |\n| 2 |\n",
  tableInItemLazy: "- x\n\n  a | b\n-|-\n|1|2|\n|1|2|\n",
  itemFenceThenCol0Comment: "- ```\n<!--\n\n- a\n- a\n-->\n",
  orderedLazyFence: "text\n2. ```\n- a\n",
  definitionsOnly: "[a]: http://x\n\n".repeat(10),
  commentsOnly: "<!-- c -->\n\n".repeat(10),
  divsOnly: "<div>\n\n".repeat(10),
  frontMatterOnly: "---\na: 1\n---\n",
  footnotesOnly: "[^a]: x\n\n".repeat(10),
  commentBangEnd: "<!--\n--!>\n- a\n- b\n-->\n",
};

describe("minimumMarkdownBlocks never exceeds the elements the adapter builds", () => {
  for (const [name, content] of Object.entries(MARKDOWN_CASES)) {
    it(name, async () => {
      const doc = await populate(md(content));
      const elements = countElements(doc.getXmlFragment("default"));
      expect(minimumMarkdownBlocks(content)).toBeLessThanOrEqual(elements);
      expect(minimumStateBytes(md(content))).toBeLessThanOrEqual(
        Y.encodeStateAsUpdate(doc).byteLength,
      );
      doc.destroy();
    });
  }

  it("counts the dense shapes it exists for", () => {
    expect(minimumMarkdownBlocks("x\n\n".repeat(100))).toBe(100);
    expect(minimumMarkdownBlocks("- x\n".repeat(100))).toBe(200);
    expect(minimumMarkdownBlocks("| a |\n| - |\n".concat("| x |\n".repeat(100)))).toBe(201);
  });
});

describe("plaintext lower bound", () => {
  const cases = ["", "x", "\n".repeat(200), "x\n".repeat(200), "### h\r\n".repeat(50), "a\rb\rc"];
  for (const content of cases) {
    it(`never exceeds the real state: ${JSON.stringify(content.slice(0, 12))}`, async () => {
      const doc = await populate(txt(content));
      expect(minimumStateBytes(txt(content))).toBeLessThanOrEqual(
        Y.encodeStateAsUpdate(doc).byteLength,
      );
      doc.destroy();
    });
  }

  it("returns 0 for .docx, which its own gates bound", () => {
    expect(
      minimumStateBytes({ format: "docx", html: "", comments: [], footnoteBodies: {}, issues: [] }),
    ).toBe(0);
  });
});

describe("MIN_STATE_BYTES_PER_BLOCK", () => {
  it("is at most the state per element of the cheapest measured shape", async () => {
    // `---` blocks are bare `horizontalRule` elements: the smallest block.
    const doc = await populate(md("---\n\n".repeat(500)));
    const perBlock = Y.encodeStateAsUpdate(doc).byteLength / 500;
    expect(perBlock).toBeGreaterThanOrEqual(MIN_STATE_BYTES_PER_BLOCK);
    doc.destroy();
  });
});

/**
 * #2621 review / CodeQL: the scan runs on every non-blank line of every `.md`
 * open and reload, synchronously, before the populate. A regex with two
 * adjacent quantified runs over overlapping characters backtracks
 * quadratically on a long run of those characters that does not end in a
 * match (80,000 spaces after `>` took 7.2 s through the old fence opener).
 */
describe("the scan is linear in the line length", () => {
  const N = 100_000;
  const runs = [" ", "\t", ">", " \t>", "> ", "-", "- ", "|", "| -", "`", "~", "#", "1", "<!--"];
  const heads = ["", "- ", "1. ", "> ", "```", "| a |\n| - |\n", "<!--\n", "a | b\n"];
  const lines: string[] = [];
  for (const head of heads) {
    for (const run of runs) {
      const body = run.repeat(Math.ceil(N / run.length)).slice(0, N);
      lines.push(`${head}${body}x`, `${head}-${body}- x`, `${head}${body}`);
    }
  }

  const LIMIT_MS = 50;
  /**
   * The fastest of up to three timings. A busy runner can pause for 50 ms inside
   * any one of them, while a backtracking scan is slow every time. Past a second
   * it is no pause, so it reports at once instead of running into the test's limit.
   */
  const fastestMs = (scan: () => void): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = performance.now();
      scan();
      best = Math.min(best, performance.now() - start);
      if (best <= LIMIT_MS || best > 1000) break;
    }
    return best;
  };

  it("every regex literal in block-count.ts finishes a 100k-character adversarial run fast", () => {
    const source = fs.readFileSync(
      path.join(import.meta.dirname, "../../src/server/documents/block-count.ts"),
      "utf8",
    );
    const file = ts.createSourceFile("block-count.ts", source, ts.ScriptTarget.Latest, true);
    const regexes: RegExp[] = [];
    const visit = (node: ts.Node): void => {
      if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
        const text = node.getText(file);
        const end = text.lastIndexOf("/");
        regexes.push(new RegExp(text.slice(1, end), text.slice(end + 1).replace("g", "")));
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(regexes.length).toBeGreaterThan(0);
    for (const re of regexes) {
      for (const line of lines) {
        const ms = fastestMs(() => re.test(line));
        if (ms > LIMIT_MS)
          expect.fail(`${re} took ${ms.toFixed(0)} ms on ${JSON.stringify(line.slice(0, 20))}…`);
      }
    }
  });

  it("minimumMarkdownBlocks finishes each adversarial line fast", () => {
    for (const line of lines) {
      const ms = fastestMs(() => minimumMarkdownBlocks(line));
      if (ms > LIMIT_MS)
        expect.fail(`took ${ms.toFixed(0)} ms on ${JSON.stringify(line.slice(0, 20))}…`);
    }
  });

  it("the review's pathological line: '>' then 80,000 spaces then 'x'", () => {
    const line = `>${" ".repeat(80_000)}x`;
    expect(minimumMarkdownBlocks(line)).toBe(1);
    expect(fastestMs(() => minimumMarkdownBlocks(line))).toBeLessThanOrEqual(LIMIT_MS);
  });
});
