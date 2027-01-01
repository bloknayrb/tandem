/**
 * `squareTables` (#2362): a table with short rows is loaded with them filled up,
 * so that the editor has nothing to repair when it shows the file.
 */

import type { Root, Table } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { loadMarkdown, mdParser, saveMarkdown } from "../../../src/server/file-io/markdown.js";
import { MAX_ADDED_CELLS, squareTables } from "../../../src/server/file-io/md-tree.js";
import { buildListItemsFromTree, mdastToYDoc } from "../../../src/server/file-io/mdast-ydoc.js";

const uneven = (markdown: string): Root => mdParser.parse(markdown, { evenTables: false });
const widths = (tree: Root): number[][] =>
  (tree.children as Table[])
    .filter((n) => n.type === "table")
    .map((t) => t.children.map((row) => row.children.length));

/** The rows of the first table in a document, as text. */
const rows = (markdown: string): string[] => {
  const doc = new Y.Doc();
  loadMarkdown(doc, markdown);
  return saveMarkdown(doc)
    .split("\n")
    .filter((line) => line.startsWith("|"));
};

describe("short table rows", () => {
  it("are filled up at the end, so no value changes its column", () => {
    expect(widths(mdParser.parse("| a | b |\n|---|---|\n| 3 |\n| 4 |\n"))).toEqual([[2, 2, 2]]);
    expect(rows("| a | b |\n|---|---|\n| 3 |\n| 4 |\n").slice(2)).toEqual(["| 3 | |", "| 4 | |"]);
  });

  it("include a header shorter than a row", () => {
    const tree = mdParser.parse("| a |\n|:--|\n| 1 | 2 |\n");
    expect(widths(tree)).toEqual([[2, 2]]);
    expect((tree.children[0] as Table).align).toEqual(["left", null]);
  });

  it("save as they would have without", () => {
    const tree = uneven("| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 |\n");
    const save = () => {
      const doc = new Y.Doc();
      mdastToYDoc(doc, tree);
      return saveMarkdown(doc);
    };
    const before = save();
    squareTables(tree);
    expect(widths(tree)).toEqual([[3, 3, 3]]);
    expect(save()).toBe(before);
  });

  it("are filled up inside a list item, a quote and an inserted list item", () => {
    const inList = mdParser.parse("- | a | b |\n  |---|---|\n  | 1 |\n");
    const doc = new Y.Doc();
    doc.getXmlFragment("default").insert(0, buildListItemsFromTree(doc, inList).items);
    const quoted = new Y.Doc();
    loadMarkdown(quoted, "> | a | b |\n> |---|---|\n> | 1 |\n");
    for (const d of [doc, quoted]) {
      const [table] = (d.getXmlFragment("default").get(0) as Y.XmlElement).toArray();
      const cells = (table as Y.XmlElement).toArray().map((row) => (row as Y.XmlElement).length);
      expect(cells).toEqual([2, 2]);
    }
  });

  it("stay as they are past the limit, a whole table at a time", () => {
    const big = `| a | b |\n|---|---|\n${"| 1 |\n".repeat(3)}`;
    const small = "| a | b |\n|---|---|\n| 1 |\n";
    const tree = uneven(`${small}\n${big}\n${small}`);
    squareTables(tree, 3);
    expect(widths(tree)).toEqual([
      [2, 2],
      [2, 1, 1, 1],
      [2, 2],
    ]);
  });

  it("have a limit that a wide header over many rows cannot pass", () => {
    const wide = 200;
    const header = `|${" a |".repeat(wide)}\n|${"---|".repeat(wide)}\n`;
    const count = Math.ceil(MAX_ADDED_CELLS / wide) + 1;
    const [table] = widths(mdParser.parse(header + "| 1 |\n".repeat(count)));
    expect(table.slice(1).every((n) => n === 1)).toBe(true);
  });
});
