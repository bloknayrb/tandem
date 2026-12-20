import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Editor, type JSONContent } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { FindReplaceExtension } from "../../src/client/editor/extensions/find-replace";
import { findBreaks } from "../../src/client/editor/extensions/pmd-breaks";
import {
  buildPmdDecorations,
  PmdViewExtension,
  pmdViewKey,
} from "../../src/client/editor/extensions/pmd-view";
import { readBreakRules, readNumberRules } from "../../src/server/file-io/pmd/view-data";
import { DEFAULT_BREAK_RULES, type PmdViewData } from "../../src/shared/pmd/view-data";

/**
 * pmd-render PR B: a raw table block drawn as a real table while the caret,
 * an annotation and the active find match are out of it; the source shows
 * otherwise. The document is never written.
 */

const editors: Editor[] = [];

const invoice = readFileSync(join(__dirname, "../fixtures/pmd/invoice.pmd"), "utf8");
const style = invoice.slice(invoice.indexOf("%PMD:style\n") + 11);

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

const rawBlock = (text: string): JSONContent => ({
  type: "paragraph",
  attrs: { markdownHtml: true },
  content: [{ type: "text", text }],
});
const para = (text: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});

function makeEditor(content: JSONContent[], format = "pmd", find = false) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    content: { type: "doc", content },
    extensions: [
      ...buildSchemaExtensions(),
      PmdViewExtension.configure({ getFormat: () => format }),
      ...(find ? [FindReplaceExtension] : []),
    ],
  });
  editors.push(editor);
  return editor;
}

function setData(editor: Editor, data: PmdViewData) {
  editor.view.dispatch(editor.state.tr.setMeta(pmdViewKey, { data }));
}

/** Put the caret in the first paragraph, out of the table. */
function caretAtStart(editor: Editor) {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));
}

afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

/** A real key press (Tiptap's keyboardShortcut keeps only the steps, not a caret move). */
function press(editor: Editor, key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  editor.view.someProp("handleKeyDown", (f) => f(editor.view, event));
}

const cellTexts = (row: Element) => [...row.children].map((c) => c.textContent);

describe("drawing a raw table (PR B)", () => {
  it("draws the table in place of its source, with caption, scopes and joins", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    const dom = editor.view.dom;
    const table = dom.querySelector("table.pmd-table") as HTMLTableElement;
    expect(table).not.toBeNull();
    const caption = table.querySelector("caption") as HTMLElement;
    expect(caption.textContent).toBe("Order lines and totals, in euros.");
    expect(caption.style.captionSide).toBe("bottom");
    expect(cellTexts(table.querySelector("thead tr") as Element)).toEqual([
      "Item",
      "Qty",
      "Unit price",
      "Net",
    ]);
    const body = [...table.querySelectorAll("tbody tr")].map(
      (r) => [...r.children] as HTMLElement[],
    );
    expect(body).toHaveLength(7);
    expect(body[0][0].tagName).toBe("TH");
    expect(body[0][0].getAttribute("scope")).toBe("row");
    expect(body[4][0].getAttribute("colspan")).toBe("3");
    // The source is hidden but for its last character, the caret's landing place.
    const p = dom.querySelector(".pmd-table-drawn") as HTMLElement;
    expect(p.getAttribute("data-pmd-id")).toBe("order");
    expect(p.querySelector(".pmd-anchor")?.textContent).toBe(":");
    expect(p.querySelector(".pmd-hide")?.textContent?.startsWith("::: table")).toBe(true);
  });

  it("marks the table's rows with their ids, as link targets", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    expect(editor.view.dom.querySelector('tr[data-pmd-id="total"]')).not.toBeNull();
  });

  it("formats number cells with the style's marks, and leaves other cells as written", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    const first = () => [...(editor.view.dom.querySelector("tbody tr") as Element).children];
    // No style yet: the default marks, no grouping.
    expect([first()[1].textContent, first()[2].textContent]).toEqual(["1200", "4.50"]);
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: {},
      numbers: readNumberRules(style),
    });
    expect([first()[0].textContent, first()[1].textContent, first()[2].textContent]).toEqual([
      "Paper, A4, 80 g",
      "1.200",
      "4,50",
    ]);
  });

  it("shows the source while the caret is in it, and draws it again when the caret leaves", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    expect(editor.view.dom.querySelector("table.pmd-table")).not.toBeNull();
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 12)));
    expect(editor.view.dom.querySelector("table.pmd-table")).toBeNull();
    expect(editor.view.dom.querySelector(".pmd-table-source")?.getAttribute("data-pmd-id")).toBe(
      "order",
    );
    caretAtStart(editor);
    expect(editor.view.dom.querySelector("table.pmd-table")).not.toBeNull();
  });

  it("puts the caret on a pressed cell's source, which then shows", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    const cell = editor.view.dom.querySelector("tbody tr td") as HTMLElement;
    cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    const { from } = editor.state.selection;
    const start = 9 + 1; // "Before." paragraph is 9 positions; the table's text starts one in.
    expect(order.slice(from - start)).toMatch(/^ ?1200 \|/);
    expect(editor.view.dom.querySelector("table.pmd-table")).toBeNull();
  });

  it("shows the source while a find match is in it", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)], "pmd", true);
    caretAtStart(editor);
    expect(editor.view.dom.querySelector("table.pmd-table")).not.toBeNull();
    editor.commands.find({
      query: "Paper",
      caseSensitive: false,
      wholeWord: false,
      regexMode: false,
    });
    expect(editor.view.dom.querySelector("table.pmd-table")).toBeNull();
    editor.commands.find({
      query: "Before",
      caseSensitive: false,
      wholeWord: false,
      regexMode: false,
    });
    expect(editor.view.dom.querySelector("table.pmd-table")).not.toBeNull();
    // A match that is not the active one shows the source too, so it can be seen.
    editor.commands.find({ query: "e", caseSensitive: false, wholeWord: false, regexMode: false });
    expect(editor.view.dom.querySelector("table.pmd-table")).toBeNull();
    editor.commands.findClose();
    expect(editor.view.dom.querySelector("table.pmd-table")).not.toBeNull();
  });

  it("shows the source while an annotation is drawn over its text", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    const doc = editor.state.doc;
    const reveal = { from: 1, to: 1 };
    const classes = (set: DecorationSet) =>
      set.find().map((d) => (d.spec as { key?: string }).key ?? "");
    const plain = buildPmdDecorations(doc, reveal);
    expect(classes(plain).some((k) => k.startsWith("table:"))).toBe(true);
    const annotations = DecorationSet.create(doc, [
      Decoration.inline(40, 44, { class: "tandem-highlight" }),
    ]);
    const marked = buildPmdDecorations(doc, reveal, undefined, undefined, undefined, {
      annotations,
      find: null,
    });
    expect(classes(marked).some((k) => k.startsWith("table:"))).toBe(false);
  });

  it("inherits number marks from the directive a table sits in", () => {
    const [order] = tables();
    const editor = makeEditor([
      para("Before."),
      {
        type: "paragraph",
        attrs: { markdownHtml: true },
        content: [{ type: "text", text: "::: note {.de}" }],
      },
      rawBlock(order),
      {
        type: "paragraph",
        attrs: { markdownHtml: true },
        content: [{ type: "text", text: ":::" }],
      },
    ]);
    caretAtStart(editor);
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: {},
      numbers: readNumberRules('.de { number-decimal: ","; number-group: "." }'),
    });
    const cells = [...(editor.view.dom.querySelector("tbody tr") as Element).children];
    expect([cells[1].textContent, cells[2].textContent]).toEqual(["1.200", "4,50"]);
  });

  it("lets marks set on body reach a drawn table", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: {},
      numbers: readNumberRules('body { number-decimal: ","; number-group: "." }'),
    });
    const cells = [...(editor.view.dom.querySelector("tbody tr") as Element).children];
    expect([cells[1].textContent, cells[2].textContent]).toEqual(["1.200", "4,50"]);
  });

  it("keeps a table too big to draw a link target by its id, with the caret elsewhere", () => {
    const rows = Array.from({ length: 5001 }, (_, k) => `| r${k} |`).join("\n");
    const editor = makeEditor([
      para("Before."),
      rawBlock(`::: table {#big}\n| h |\n| - |\n${rows}\n:::`),
    ]);
    caretAtStart(editor);
    expect(editor.view.dom.querySelector('[data-pmd-id="big"]')).not.toBeNull();
  });

  it("puts the caret at the block's start when the caption is pressed", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    const caption = editor.view.dom.querySelector("table.pmd-table caption") as HTMLElement;
    caption.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
    );
    expect(editor.state.selection.from).toBe(10);
    expect(editor.view.dom.querySelector("table.pmd-table")).toBeNull();
  });

  it("leaves the drawing up for a press on the wrap itself, its scrollbar", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    const wrap = editor.view.dom.querySelector(".pmd-table-wrap") as HTMLElement;
    wrap.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(editor.state.selection.from).toBe(1);
    expect(editor.view.dom.querySelector("table.pmd-table")).not.toBeNull();
  });

  it("lines a number column up at the end, cells shown as written included", () => {
    const text =
      "::: table\n:: column\n:: column {type=number decimals=2}\n| a | b |\n| - | - |\n| x | 4.50 |\n| y | 12 |\n:::";
    const editor = makeEditor([para("Before."), rawBlock(text)]);
    caretAtStart(editor);
    const rows = [...editor.view.dom.querySelectorAll("tbody tr")];
    const cells = rows.map((r) => r.children[1] as HTMLElement);
    expect(cells.map((c) => c.textContent)).toEqual(["4.50", "12"]);
    expect(cells.map((c) => c.style.textAlign)).toEqual(["end", "end"]);
    expect((rows[0].children[0] as HTMLElement).style.textAlign).toBe("");
  });

  it("never joins a drawn table's hidden source into the paragraph beside it", () => {
    const [order] = tables();
    const editor = makeEditor([para("Intro."), rawBlock(order), para("After.")]);
    // Delete at the end of "Intro." steps into the table instead of joining.
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7)));
    press(editor, "Delete");
    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(1).attrs.markdownHtml).toBe(true);
    expect(editor.state.selection.from).toBe(9);
    // Backspace at the start of "After." steps back into it.
    const after = editor.state.doc.content.size - "After.".length - 1;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, after)),
    );
    press(editor, "Backspace");
    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(2).textContent).toBe("After.");
    expect(editor.state.selection.from).toBe(after - 2);
  });

  it("shows numbers as written when working out their marks would cost too much", () => {
    const rows = Array.from({ length: 600 }, (_, k) => `| r${k} | 1200 | {.c${k}}`).join("\n");
    const text = `::: table\n:: column\n:: column {type=number}\n| a | b |\n| - | -: |\n${rows}\n:::`;
    const editor = makeEditor([para("Before."), rawBlock(text)]);
    caretAtStart(editor);
    const css = Array.from({ length: 1000 }, (_, k) => `.c${k} td { number-group: "," }`).join(
      "\n",
    );
    setData(editor, { breaks: [...DEFAULT_BREAK_RULES], form: {}, numbers: readNumberRules(css) });
    const cell = editor.view.dom.querySelector("tbody tr td:nth-child(2)") as HTMLElement;
    expect(cell.textContent).toBe("1200");
    // A modest style over the same table is worked out.
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: {},
      numbers: readNumberRules('table { number-group: "," }'),
    });
    const again = editor.view.dom.querySelector("tbody tr td:nth-child(2)") as HTMLElement;
    expect(again.textContent).toBe("1,200");
  });

  it("keeps rows whose classes join to the same text apart", () => {
    const text =
      "::: table\n:: column\n:: column {type=number}\n| a | b |\n| - | - |\n| x | 1200 | {.a.b}\n| y | 1200 | {.a .b}\n:::";
    const editor = makeEditor([para("Before."), rawBlock(text)]);
    caretAtStart(editor);
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: {},
      numbers: readNumberRules('.a td { number-group: "," }'),
    });
    const rows = [...editor.view.dom.querySelectorAll("tbody tr")];
    expect(rows.map((r) => r.children[1].textContent)).toEqual(["1200", "1,200"]);
    expect((rows[1].children[1] as HTMLElement).style.whiteSpace).toBe("nowrap");
  });

  it("shares one number-format budget across all the tables of a build", async () => {
    const table = (n: number) =>
      rawBlock(
        `::: table\n:: column\n:: column {type=number}\n| a${n} | b |\n| - | - |\n${Array.from(
          { length: 150 },
          (_, k) => `| r | 1200 | {.c${k}}`,
        ).join("\n")}\n:::`,
      );
    const editor = makeEditor([para("Before."), table(1), table(2), table(3), table(4)]);
    caretAtStart(editor);
    const css = Array.from({ length: 300 }, (_, k) => `.c${k} td { number-group: "," }`).join("\n");
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: {},
      numbers: [...readNumberRules(css), ...readNumberRules('table { number-group: "," }')],
    });
    const firsts = () =>
      [...editor.view.dom.querySelectorAll("table.pmd-table")].map(
        (t) => t.querySelector("tbody tr")?.children[1].textContent,
      );
    // Each table alone fits; together they don't, so the later ones show as written...
    expect(firsts()).toEqual(["1,200", "1,200", "1200", "1200"]);
    // ...until the build the plugin asks for next, where the ones worked out cost nothing.
    await new Promise((r) => setTimeout(r, 0));
    expect(firsts()).toEqual(["1,200", "1,200", "1,200", "1,200"]);
  });

  it("stops asking for builds once the document is no longer a .pmd", async () => {
    let format = "pmd";
    const element = document.createElement("div");
    document.body.appendChild(element);
    const rows = Array.from({ length: 150 }, (_, k) => `| r | 1200 | {.c${k}}`).join("\n");
    const table = (n: number) =>
      rawBlock(
        `::: table\n:: column\n:: column {type=number}\n| a${n} | b |\n| - | - |\n${rows}\n:::`,
      );
    const editor = new Editor({
      element,
      content: { type: "doc", content: [para("Before."), table(1), table(2), table(3), table(4)] },
      extensions: [
        ...buildSchemaExtensions(),
        PmdViewExtension.configure({ getFormat: () => format }),
      ],
    });
    editors.push(editor);
    caretAtStart(editor);
    let dispatched = 0;
    editor.on("transaction", () => {
      dispatched++;
    });
    const css = Array.from({ length: 300 }, (_, k) => `.c${k} td { number-group: "," }`).join("\n");
    // The data makes the .pmd build defer a table; switched to .md, nothing asks again.
    setData(editor, { breaks: [...DEFAULT_BREAK_RULES], form: {}, numbers: readNumberRules(css) });
    format = "md";
    const before = dispatched;
    for (let k = 0; k < 5; k++) await new Promise((r) => setTimeout(r, 0));
    expect(dispatched - before).toBeLessThanOrEqual(1);
  });

  it("does not count row ids and classes no rule names in what the marks cost", () => {
    const rows = Array.from({ length: 600 }, (_, k) => `| r${k} | 1200 | {#r${k} .x${k}}`).join(
      "\n",
    );
    const text = `::: table\n:: column\n:: column {type=number}\n| a | b |\n| - | -: |\n${rows}\n:::`;
    const editor = makeEditor([para("Before."), rawBlock(text)]);
    caretAtStart(editor);
    const css = Array.from({ length: 1000 }, (_, k) => `.c${k} td { number-group: " " }`).join(
      "\n",
    );
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: {},
      numbers: [...readNumberRules(css), ...readNumberRules('table { number-group: "," }')],
    });
    const cell = editor.view.dom.querySelector("tbody tr td:nth-child(2)") as HTMLElement;
    expect(cell.textContent).toBe("1,200");
  });

  it("scrolls to the caret when a pressed cell's source replaces the drawing", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    let scrolled = false;
    editor.view.setProps({
      dispatchTransaction(tr) {
        if (tr.scrolledIntoView) scrolled = true;
        editor.view.updateState(editor.view.state.apply(tr));
      },
    });
    const cell = editor.view.dom.querySelector("tbody tr td") as HTMLElement;
    cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(scrolled).toBe(true);
  });

  it("counts a selector's classes in what working out the marks costs", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    const many = `td${".a".repeat(1000)}`;
    const css = Array.from({ length: 1000 }, () => `${many} { number-group: " " }`).join("\n");
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: {},
      numbers: [...readNumberRules('table { number-group: "," }'), ...readNumberRules(css)],
    });
    const cells = [...(editor.view.dom.querySelector("tbody tr") as Element).children];
    expect(cells[1].textContent).toBe("1200");
  });

  it("extends the selection to a cell on a shift-press", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    const cell = editor.view.dom.querySelector("tbody tr td") as HTMLElement;
    cell.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, shiftKey: true }),
    );
    expect(editor.state.selection.anchor).toBe(1);
    expect(editor.state.selection.head).toBeGreaterThan(10);
  });

  it("puts a collapsed caret on a shift-press when the selection is not text", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 0)));
    const cell = editor.view.dom.querySelector("tbody tr td") as HTMLElement;
    cell.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, shiftKey: true }),
    );
    expect(editor.state.selection).toBeInstanceOf(TextSelection);
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.head).toBeGreaterThan(10);
  });

  it("draws a table when an annotation only touches its edge", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    const doc = editor.state.doc;
    const annotations = DecorationSet.create(doc, [
      Decoration.inline(1, 10, { class: "tandem-highlight" }),
    ]);
    const set = buildPmdDecorations(doc, { from: 1, to: 1 }, undefined, undefined, undefined, {
      annotations,
      find: null,
    });
    expect(
      set.find().some((d) => ((d.spec as { key?: string }).key ?? "").startsWith("table:")),
    ).toBe(true);
  });

  it("leaves a block that does not read as a table as source", () => {
    const editor = makeEditor([para("Before."), rawBlock("::: table\n| a | b |\n| - |\n:::")]);
    caretAtStart(editor);
    expect(editor.view.dom.querySelector("table.pmd-table")).toBeNull();
  });

  it("never writes the document, and draws nothing for a file that is not .pmd", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order)]);
    caretAtStart(editor);
    expect(editor.state.doc.child(1).textContent).toBe(order);
    const md = makeEditor([para("Before."), rawBlock(order)], "md");
    caretAtStart(md);
    expect(md.view.dom.querySelector("table.pmd-table")).toBeNull();
  });

  it("breaks pages by a table's id and type even when it is too big to draw", () => {
    const rows = Array.from({ length: 5001 }, (_, k) => `| r${k} |`).join("\n");
    const big = `::: table {#big}\n| h |\n| - |\n${rows}\n:::`;
    const editor = makeEditor([para("Before."), rawBlock(big), para("After.")]);
    caretAtStart(editor);
    expect(editor.view.dom.querySelector("table.pmd-table")).toBeNull();
    const byId = findBreaks(editor.state.doc, readBreakRules("#big { break-before: page }"));
    expect([...byId.gaps]).toEqual([9]);
    const asP = findBreaks(editor.state.doc, readBreakRules("p { break-after: page }"));
    expect(asP.gaps.has(9 + editor.state.doc.child(1).nodeSize)).toBe(false);
  });

  it("lets the style break pages before a raw table, by its id", () => {
    const [order] = tables();
    const editor = makeEditor([para("Before."), rawBlock(order), para("After.")]);
    const breaks = findBreaks(editor.state.doc, readBreakRules("#order { break-before: page }"));
    expect([...breaks.gaps]).toEqual([9]);
  });
});
