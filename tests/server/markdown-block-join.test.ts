/**
 * `joinTightItemBlocks`: two blocks of a tight list item that one newline would
 * merge get a blank line (#1741). Each row builds the tree an edit can make, and
 * asserts save → parse → the same blocks, because the merged file is itself
 * stable under a second save.
 */

import type { BlockContent, List, ListItem, Root } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { loadMarkdown, saveMarkdown } from "../../src/server/file-io/markdown";
import { mdParser } from "../../src/server/file-io/md-parser";
import { mdastToYDoc } from "../../src/server/file-io/mdast-ydoc";

const p = (value: string): BlockContent => ({
  type: "paragraph",
  children: [{ type: "text", value }],
});
const item = (...children: BlockContent[]): ListItem => ({
  type: "listItem",
  spread: false,
  children,
});
const list = (over: Partial<List>, ...children: ListItem[]): List => ({
  type: "list",
  ordered: false,
  spread: false,
  children,
  ...over,
});
const quote = (...children: BlockContent[]): BlockContent => ({ type: "blockquote", children });
const table: BlockContent = {
  type: "table",
  align: [null],
  children: ["h", "c"].map((value) => ({
    type: "tableRow",
    children: [{ type: "tableCell", children: [{ type: "text", value }] }],
  })),
};

function save(...blocks: BlockContent[]): string {
  const doc = new Y.Doc();
  mdastToYDoc(doc, { type: "root", children: [list({}, item(...blocks))] } as Root);
  return saveMarkdown(doc);
}

/** Block types, nested, of the one item in a saved file. */
function shape(node: { type: string; children?: unknown[] }): unknown {
  // An empty paragraph has no Markdown: an emptied bullet reopens with no child.
  const kids = ((node.children ?? []) as Array<{ type: string; children?: unknown[] }>).filter(
    (k) => k.type !== "paragraph" || (k.children ?? []).length > 0,
  );
  return node.type === "paragraph" || node.type === "table"
    ? node.type
    : [node.type, ...kids.map(shape)];
}

describe("blocks of a tight item stay apart", () => {
  it.each<[string, BlockContent[]]>([
    ["paragraph after a nested list", [p("a"), list({}, item(p("x"))), p("deep")]],
    [
      "paragraph after a list two deep",
      [p("a"), list({}, item(p("x"), list({}, item(p("y"))))), p("deep")],
    ],
    ["paragraph after a quote", [p("a"), quote(p("q")), p("deep")]],
    ["quote after a quote", [quote(p("q")), quote(p("r"))]],
    ["table after a quote", [quote(p("q")), table]],
    ["paragraph after a table", [p("a"), table, p("deep")]],
    ["rule after a paragraph", [p("a"), { type: "thematicBreak" }]],
    ["emptied nested bullet", [p("a"), list({}, item({ type: "paragraph", children: [] }))]],
    ["list from 5 after a paragraph", [p("a"), list({ ordered: true, start: 5 }, item(p("x")))]],
  ])("%s", (_label, blocks) => {
    const saved = save(...blocks);
    const reopened = (mdParser.parse(saved) as Root).children[0] as List;
    expect(shape(reopened.children[0])).toEqual(shape(item(...blocks)));
  });

  it.each([
    "- a\n  - x\n  - y\n- b\n",
    "- a\n  > # q\n  after\n",
    "- a\n  - # h\n  after\n",
    "- a\n  - x\n  5. n\n",
    "- a\n  > q\n  5. n\n",
    "- a\n  1. x\n  2) n\n",
    "- a\n  >\n  x\n",
    "- a\n  <div>\n",
    "- # a\n  [l]: u\n  [m]: v\n",
    "- a\n  > q\n  ## h\n",
    "1. a\n   1. x\n2. b\n",
    "- a\n  ```\n  code\n  ```\n  after\n",
  ])("adds nothing to a file that parses that way already: %j", (source) => {
    const doc = new Y.Doc();
    loadMarkdown(doc, source);
    expect(saveMarkdown(doc)).toBe(source);
  });
});
