/**
 * The pre-parse block count is a LOWER bound (#1982): it must never exceed the
 * elements the real adapters build, or the fast-fail would refuse a document
 * whose state fits. Each case runs through the real adapter and compares.
 */

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  MIN_STATE_BYTES_PER_BLOCK,
  minimumMarkdownBlocks,
  minimumStateBytes,
} from "../../src/server/documents/block-count.js";
import { getAdapter, type Prepared } from "../../src/server/file-io/index.js";
import { withInternal } from "../../src/shared/origins.js";

function populate(prepared: Prepared): Y.Doc {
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

const md = (content: string): Prepared => ({ format: "md", content, issues: [] });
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
};

describe("minimumMarkdownBlocks never exceeds the elements the adapter builds", () => {
  for (const [name, content] of Object.entries(MARKDOWN_CASES)) {
    it(name, () => {
      const doc = populate(md(content));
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
    it(`never exceeds the real state: ${JSON.stringify(content.slice(0, 12))}`, () => {
      const doc = populate(txt(content));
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
  it("is at most the state per element of the cheapest measured shape", () => {
    // `---` blocks are bare `horizontalRule` elements: the smallest block.
    const doc = populate(md("---\n\n".repeat(500)));
    const perBlock = Y.encodeStateAsUpdate(doc).byteLength / 500;
    expect(perBlock).toBeGreaterThanOrEqual(MIN_STATE_BYTES_PER_BLOCK);
    doc.destroy();
  });
});
