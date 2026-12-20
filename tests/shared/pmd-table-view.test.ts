import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readTableBlock, type TableView } from "../../src/shared/pmd/table-view";

/**
 * pmd-render PR B: a raw table block of a `.pmd` read into rows and cells for
 * the editor to draw, or null (it stays source).
 */

const invoice = readFileSync(join(__dirname, "../fixtures/pmd/invoice.pmd"), "utf8");
/** The fixture's `::: table` blocks, as the editor's raw paragraph holds them. */
function tables(): string[] {
  const body = invoice.slice(invoice.indexOf("%PMD:body\n") + 10, invoice.indexOf("%PMD:style"));
  const out: string[] = [];
  const lines = body.split("\n");
  for (let k = 0; k < lines.length; k++) {
    if (!lines[k].startsWith("::: table")) continue;
    let e = k + 1;
    while (lines[e] !== ":::") e++;
    out.push(lines.slice(k, e + 1).join("\n"));
    k = e;
  }
  return out;
}

const texts = (rows: TableView["body"]) => rows.map((r) => r.cells.map((c) => c.text));

describe("readTableBlock", () => {
  it("reads the invoice's order table: header column, joins, row ids, caption, number columns", () => {
    const [order] = tables();
    const t = readTableBlock(order) as TableView;
    expect(t).not.toBeNull();
    expect(t.id).toBe("order");
    expect(t.caption).toBe("Order lines and totals, in euros.");
    expect(t.captionSide).toBe("bottom");
    expect(texts(t.head)).toEqual([["Item", "Qty", "Unit price", "Net"]]);
    expect(t.head[0].cells.map((c) => c.scope)).toEqual(["col", "col", "col", "col"]);
    expect(t.body).toHaveLength(7);
    expect(t.body[0].cells[0]).toMatchObject({
      text: "Paper, A4, 80 g",
      header: true,
      scope: "row",
    });
    expect(t.body[0].cells[1]).toMatchObject({ numberRaw: "1200", decimals: 0, align: "right" });
    expect(t.body[0].cells[2]).toMatchObject({ numberRaw: "4.50", decimals: 2 });
    // "Subtotal | < | <" is one cell three columns wide.
    expect(t.body[4].cells.map((c) => [c.text, c.colspan])).toEqual([
      ["Subtotal", 3],
      ["6662.00", 1],
    ]);
    expect(t.body[4].classes).toEqual(["sum"]);
    expect(t.body[6].id).toBe("total");
    expect(t.columns.map((c) => c.type)).toEqual([undefined, "number", "number", "number"]);
  });

  it("reads two header rows with column and row joins", () => {
    const [, deliveries] = tables();
    const t = readTableBlock(deliveries) as TableView;
    expect(t).not.toBeNull();
    expect(t.head.map((r) => r.cells.map((c) => [c.text, c.colspan, c.rowspan, c.scope]))).toEqual([
      [
        ["Depot", 1, 2, "col"],
        ["Date", 1, 2, "col"],
        ["Pallets", 2, 1, "colgroup"],
      ],
      [
        ["Sent", 1, 1, "col"],
        ["Received", 1, 1, "col"],
      ],
    ]);
    expect(t.body[0].cells[0]).toMatchObject({ text: "Leeds", rowspan: 2, scope: "rowgroup" });
    expect(texts(t.body)[1]).toEqual(["2026-11-25", "4", "3"]);
  });

  it("puts each cell's offset at its text in the block", () => {
    const [order] = tables();
    const t = readTableBlock(order) as TableView;
    for (const row of [...t.head, ...t.body]) {
      for (const c of row.cells) {
        if (c.text === "<" || c.text === "^") continue;
        expect(order.slice(c.at, c.at + c.text.length)).toBe(c.text);
      }
    }
  });

  it("reads a bare table with two header rows; < and ^ there are text", () => {
    const t = readTableBlock("| a | b |\n| c | < |\n|---|---|\n| 1 | ^ |") as TableView;
    expect(texts(t.head)).toEqual([
      ["a", "b"],
      ["c", "<"],
    ]);
    expect(texts(t.body)).toEqual([["1", "^"]]);
  });

  it("draws an escaped join mark as the mark", () => {
    const t = readTableBlock("::: table\n| a | b |\n|---|---|\n| 1 | \\< |\n:::") as TableView;
    expect(texts(t.body)).toEqual([["1", "<"]]);
  });

  it("puts a caption written before the table on top", () => {
    const t = readTableBlock("::: table\nThe caption\nsecond line\n\n| a |\n|---|\n| 1 |\n:::");
    expect(t).toMatchObject({ caption: "The caption second line", captionSide: "top" });
  });

  it("reads a table indented in a container by the opener's indentation", () => {
    const t = readTableBlock("  ::: table\n  | a |\n  |---|\n  | 1 |\n  :::") as TableView;
    expect(texts(t.body)).toEqual([["1"]]);
    expect(t.body[0].cells[0].at).toBe("  ::: table\n  | a |\n  |---|\n  | ".length);
    expect(readTableBlock("  ::: table\n| a |\n|---|\n| 1 |\n  :::")).toBeNull();
  });

  it("leaves bad shapes as source", () => {
    const bad = [
      "::: table\n| a | b |\n|---|---|\n| < | 1 |\n:::", // < first in a row
      "::: table\n| a | b |\n|---|---|\n| ^ | 1 |\n:::", // ^ in the first body row
      "::: table\n| ^ | b |\n|---|---|\n| 1 | 2 |\n:::", // ^ in the first header row
      "::: table\n| a | b |\n|---|---|\n| 1 | 2 |\n| ^ | < |\n| x | y |\n:::", // an L, not a rectangle
      "::: table\n| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n| ^ | x | < |\n:::", // two rectangles: fine
      "::: table {header-columns=9}\n| a |\n|---|\n| 1 |\n:::",
      "::: table\n:: column\n| a | b |\n|---|---|\n| 1 | 2 |\n:::", // one column line for two
      "::: table\n| a |\n|---|\n| 1 |\ntext\n:::",
      "::: table\n| a |\n|---|\n| 1 |\n\none\n\ntwo\n:::", // two caption paragraphs
      "::: note\n| a |\n|---|\n| 1 |\n:::",
      "| a | b |\n|---|---|\n| 1 |", // short row
      "| a |\n| 1 |", // no delimiter
      "::: table\n| a |\n|---|\n| 1 |", // no closer
    ];
    expect(bad.map((b) => readTableBlock(b))).toEqual([
      null,
      null,
      null,
      null,
      expect.anything(),
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it("leaves a table past the caps as source", () => {
    const row = (n: number) => `|${" x |".repeat(n)}`;
    const wide = [row(201), `|${"---|".repeat(201)}`, row(201)].join("\n");
    expect(readTableBlock(wide)).toBeNull();
    const big = [row(100), `|${"---|".repeat(100)}`, ...Array(201).fill(row(100))].join("\n");
    expect(readTableBlock(big)).toBeNull();
  });

  it("refuses a table past the caps before parsing its cells", () => {
    const rows = Array.from({ length: 5001 }, () => "| x |").join("\n");
    expect(readTableBlock(`| h |\n| - |\n${rows}`)).toBeNull();
    const wide = `|${" a |".repeat(201)}\n|${" - |".repeat(201)}\n|${" b |".repeat(201)}`;
    expect(readTableBlock(wide)).toBeNull();
  });

  it("refuses a row with more pipes than any table may have, before parsing", () => {
    const long = `|${"x|".repeat(500)}`;
    expect(readTableBlock(`| h |\n| - |\n${long}`)).toBeNull();
  });

  it("leaves a table whose cells or caption may use a link by reference as source", () => {
    expect(readTableBlock("| a |\n| - |\n| [Acme][acme] |")).toBeNull();
    expect(readTableBlock("::: table\n| a |\n| - |\n| x |\n\nSee [acme].\n:::")).toBeNull();
    // An inline link reads as its text, so the table draws.
    expect(
      readTableBlock("| a |\n| - |\n| [Acme](https://a.example) |")?.body[0].cells[0].text,
    ).toBe("Acme");
  });

  it("leaves a table whose cells or caption hold a form field, page reference or image as source", () => {
    expect(readTableBlock("| q | a |\n| - | - |\n| Name | :field{name=full-name} |")).toBeNull();
    expect(readTableBlock("| a |\n| - |\n| :page{of=why} |")).toBeNull();
    expect(readTableBlock("::: table\n| a |\n| - |\n| 1 |\n\nSee :page{of=why}.\n:::")).toBeNull();
  });

  it("leaves a table whose caption has a setext underline as source: that is a heading", () => {
    expect(readTableBlock("::: table\n| a |\n| - |\n| 1 |\n\nTotals\n===\n:::")).toBeNull();
  });

  it("shows an escaped pipe in a code span as a pipe, as GFM reads a cell", () => {
    const t = readTableBlock("| a |\n| - |\n| `x\\|y` |");
    expect(t?.body[0].cells[0].text).toBe("x|y");
    // An escaped backslash then an escaped pipe: cmark-gfm's unescape_pipes takes
    // the backslash before the pipe only, and the inlines read `\\` as `\`.
    expect(readTableBlock("| a |\n| - |\n| a\\\\\\|b |")?.body[0].cells[0].text).toBe("a\\|b");
  });

  it("leaves a table whose caption holds HTML as source, as for a cell", () => {
    expect(readTableBlock("::: table\n| a |\n| - |\n| 1 |\n\nTotal <b>net</b>\n:::")).toBeNull();
  });

  it("takes only a plain paragraph as a caption, never a heading, list or quote", () => {
    for (const line of ["# Totals", "- item", "> quoted", "  | x |", "---", "```"]) {
      expect(readTableBlock(`::: table\n| a |\n| - |\n| 1 |\n\n${line}\n:::`)).toBeNull();
    }
    expect(readTableBlock("::: table\n| a |\n| - |\n| 1 |\n\nTotals.\n:::")?.caption).toBe(
      "Totals.",
    );
  });
});
