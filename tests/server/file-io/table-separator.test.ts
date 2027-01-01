/**
 * A table's separator line comes back from a save as the file spells it
 * (`src/server/file-io/table-separator.ts`), and nothing else ever takes its place.
 */

import type { Root, Table } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  loadMarkdown,
  loadMarkdownTree,
  mdParser,
  saveMarkdown,
  type Writer,
} from "../../../src/server/file-io/markdown.js";
import { mdastToYDoc, yDocToMdast } from "../../../src/server/file-io/mdast-ydoc.js";
import { listComments } from "../../../src/server/file-io/pmd/comment-list.js";
import { writeComments } from "../../../src/server/file-io/pmd/comments-out.js";
import { comparableTexts } from "../../../src/server/file-io/pmd/compare.js";
import { parseContainer } from "../../../src/server/file-io/pmd/container.js";
import { loadPmd, savePmd } from "../../../src/server/file-io/pmd/file.js";

const open = (source: string): Y.Doc => {
  const doc = new Y.Doc();
  loadMarkdown(doc, source);
  return doc;
};
const save = (source: string): string => saveMarkdown(open(source));
const tableOf = (doc: Y.Doc): Y.XmlElement => doc.getXmlFragment("default").get(0) as Y.XmlElement;

describe("a .md file keeps its separator lines", () => {
  it.each([
    ["short", "| a | b |\n|---|---|\n| 1 | 2 |\n"],
    ["with alignment", "| a | b | c |\n|:---|:---:|---:|\n| 1 | 2 | 3 |\n"],
    ["with spaces", "| a | b |\n| :--- | ---: |\n| 1 | 2 |\n"],
    ["of uneven lengths", "| a | b |\n|:-------|--|\n| 1 | 2 |\n"],
    ["of one column", "| a |\n|---|\n"],
    ["in a quote", "> | a |\n> |---|\n> | 1 |\n"],
    ["in a quote in a list", "- x\n\n  > | a |\n  > |---|\n"],
    ["in a footnote", "x[^1]\n\n[^1]: n\n\n    | a |\n    |---|\n    | 1 |\n"],
    ["beside a formula", "| $x$ | b |\n|---|---|\n| $z$ | $5 |\n"],
    ["with CRLF", "| a | b |\r\n|---|:---|\r\n| 1 | 2 |\r\n"],
    ["after a byte order mark", "\ufeff| a |\n|---|\n"],
    ["two tables", "| a |\n|---|\n\nx\n\n| b |\n|:-----|\n"],
  ])("%s", (_, source) => {
    expect(save(source)).toBe(source);
  });

  it.each([
    ["no pipes at the ends", "a | b\n--- | ---\n1 | 2\n", "| - | - |"],
    ["spaces after it", "| a | b |\n|---|---|  \n| 1 | 2 |\n", "|---|---|"],
    ["a header row that gains a column", "| a | b |\n|---|---|\n| 1 | 2 | 3 |\n", "| - | - | - |"],
  ])("with %s", (_, source, line) => {
    const saved = save(source);
    expect(saved.split("\n")[1]).toBe(line);
    expect(save(saved)).toBe(saved);
  });

  it("a table too uneven to fill up stays a table", () => {
    const source = `| a | b |\n|---|---|\n| 1 | 2 | 3 |\n${"| 1 |\n".repeat(10_001)}`;
    const back = mdParser.parse(save(source), { evenTables: false });
    expect(back.children.map((n) => n.type)).toEqual(["table"]);
  });

  it("a file read again after only that line changed saves the new one", () => {
    const doc = open("| a |\n|---|\n| 1 |\n");
    const next = "| a |\n|:-----|\n| 1 |\n";
    doc.getXmlFragment("default").delete(0, doc.getXmlFragment("default").length);
    loadMarkdown(doc, next);
    expect(saveMarkdown(doc)).toBe(next);
  });
});

describe("only such a line is ever written", () => {
  it.each([
    "|---|---|\n# Injected",
    "|---|---|---|",
    "|---|",
    "|:---|---|",
    "| x | y |",
    "---|---",
    "",
  ])("not %j", (separator) => {
    const doc = open("| a | b |\n|---|---|\n| 1 | 2 |\n");
    tableOf(doc).setAttribute("separator", separator);
    expect(saveMarkdown(doc)).toBe("| a | b |\n| - | - |\n| 1 | 2 |\n");
  });

  it("a line feed in a header's code does not take cell text with it", () => {
    const doc = open("| a | b |\n|---|---|\n| 1 | 2 |\n");
    const row = tableOf(doc).get(0) as Y.XmlElement;
    const text = ((row.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.delete(0, text.length);
    text.insert(0, "x\ny", { code: {} });
    expect(saveMarkdown(doc)).toBe("| `x y` | b |\n|---|---|\n| 1 | 2 |\n");
  });
});

it("an older version is read as it wrote: without the line", () => {
  const source = "x[^1]\n\n[^1]: n\n\n    | a |\n    |---|\n    | 1 |\n";
  const reading = (as: Writer): string => {
    const doc = new Y.Doc();
    loadMarkdownTree(doc, source, mdParser.parse(source), { as });
    return doc.getXmlFragment("default").toString();
  };
  expect(reading("1.6.1")).toContain("| - |");
  expect(reading("now")).toContain("|---|");
});

describe("a .pmd file", () => {
  const pmd = (body: string, comments = "") =>
    `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${comments && `%PMD:comments\n${comments}\n`}%PMD:end\n`;
  const tree = (file: string): Root => {
    const doc = new Y.Doc();
    mdastToYDoc(doc, loadPmd(file).tree);
    return yDocToMdast(doc);
  };
  const tables = (root: Root) => root.children.filter((n): n is Table => n.type === "table");
  /** The file saved with the first table's last cell changed to `z`. */
  const edited = (file: string, change?: (table: Table) => void): string => {
    const root = tree(file);
    const [table] = tables(root);
    const cells = table.children[1].children;
    cells[cells.length - 1].children = [{ type: "text", value: "z" }];
    change?.(table);
    return savePmd(file, root).text;
  };

  it("keeps the line when a cell of the table is edited", () => {
    const file = pmd("| a | b |\n|:---|:-----:|\n| 1 | 2 |");
    expect(edited(file)).toBe(file.replace("| 2 |", "| z |"));
  });

  it("writes it with no indent, as the rows are", () => {
    const file = pmd("  | a | b |\n  |:---|:---:|  \n  | 1 | 2 |");
    expect(edited(file)).toBe(pmd("| a | b |\n|:---|:---:|\n| 1 | z |"));
  });

  it("writes its own once the columns are others", () => {
    const file = pmd("| a | b |\n|:---|---|\n| 1 | 2 |");
    expect(edited(file, (t) => (t.align = [null, null]))).toContain("\n|--|--|\n");
    const narrower = (t: Table) => {
      for (const row of t.children) row.children.pop();
      t.align = ["left"];
    };
    expect(edited(file, narrower)).toContain("\n|:--|\n");
  });

  it("keeps a comment on the table", () => {
    const note = '::: comment {at=3 by="Sam"}\nWhy?\n:::';
    const file = pmd("x\n\n| a | b |\n|---|---|\n| 1 | 2 |", note);
    expect(edited(file)).toBe(file.replace("| 2 |", "| z |"));
  });

  /** As a table pasted from a `.md` file has it, or one Claude adds. */
  const withLines = (root: Root): Root => {
    for (const table of tables(root)) table.data = { separator: "|---|" };
    return root;
  };
  const TABLE = "| a |\n|---|\n| 1 |";

  it("finds a comment's place between tables that carry a line of their own", () => {
    const file = pmd(`${TABLE}\n\nx\n\n${TABLE}`, '::: comment {at=5 by="Sam"}\nWhy?\n:::');
    const parsed = parseContainer(file);
    if (!parsed.ok) throw new Error("not a .pmd");
    const plain = listComments(parsed.container, tree(file));
    expect(plain.comments[0].place?.path).toEqual([1]);
    expect(listComments(parsed.container, withLines(tree(file)))).toEqual(plain);
  });

  it("writes a comment on one of two equal tables", () => {
    const file = pmd(`${TABLE}\n\n${TABLE}`);
    const comment = {
      id: "tandem-1",
      writer: "Sam",
      date: "2026-12-24T19:30:00Z",
      text: "Why?",
      place: { path: [0] },
    };
    const want = { put: [comment], remove: [] };
    const plain = writeComments(file, tree(file), want);
    expect(plain.text).toContain("at=1");
    expect(writeComments(file, withLines(tree(file)), want)).toEqual(plain);
  });

  it("shows no difference for the line alone, and saves nothing", () => {
    const file = pmd(TABLE);
    const texts = comparableTexts(file, withLines(tree(file)));
    expect(texts).toEqual(comparableTexts(file, tree(file)));
    expect(savePmd(file, withLines(tree(file))).text).toBe(file);
  });
});
