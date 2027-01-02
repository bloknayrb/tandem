import type { Node as PmNode } from "@tiptap/pm/model";
import { type PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, type EditorView } from "@tiptap/pm/view";
import {
  readTableBlock,
  type TableCellView,
  type TableRowView,
  type TableView,
} from "../../../shared/pmd/table-view";
import {
  DEFAULT_NUMBER_FORMAT,
  formatNumber,
  type NumberFormat,
  type NumberRule,
  resolveNumberFormat,
  type StyleElement,
} from "../../../shared/pmd/view-data";
import { redrawPlugin } from "../read-selection-now";
import { rawTableOf } from "./pmd-breaks";

/**
 * A `.pmd`'s raw table blocks drawn as tables (pmd-render PR B).
 *
 * A table Tandem's editor table can't hold reaches the editor as one raw
 * paragraph of source lines. While the local selection, every annotation and
 * every find match stay out of it, its source is hidden but for an
 * unseen last character (the caret's landing place) and a real `<table>` is
 * drawn in its place. Text from the file only ever becomes `textContent`, never
 * markup, a class or an attribute name. A press on a cell puts the caret on
 * that cell's source, which then shows to edit.
 */

const viewCache = new WeakMap<PmNode, TableView | null>();

/** The table a raw paragraph holds, or null; cached by node identity. */
export function tableViewOf(node: PmNode): TableView | null {
  if (node.type.name !== "paragraph" || !node.attrs.markdownHtml) return null;
  const hit = viewCache.get(node);
  if (hit !== undefined) return hit;
  // Offsets into the text are document offsets only when the block is all text.
  let allText = node.childCount > 0;
  node.forEach((child) => {
    if (!child.isText) allText = false;
  });
  const view = allText ? readTableBlock(node.textContent) : null;
  viewCache.set(node, view);
  return view;
}

interface Drawn {
  rules: readonly NumberRule[];
  outer: string;
  key: string;
  /** Number cells as shown (LAYOUT 7.3); a cell missing here shows as written. */
  shown: Map<TableCellView, string>;
}

const drawnCache = new WeakMap<PmNode, Drawn>();
const nodeIds = new WeakMap<PmNode, number>();
let nextId = 0;

function formatSig(f: NumberFormat): string {
  return `${f.decimal}\u0000${f.group ?? ""}\u0000${f.minus}`;
}

/**
 * How much work (selector parts compared) working out number formats may cost in one build of the
 * decorations, across all its tables: past it a table's numbers show as written
 * (a hostile style with many rules over big or many tables would otherwise hold
 * the editor for seconds on each redraw). A table already worked out costs nothing.
 */
export const MAX_FORMAT_WORK = 10_000_000;

export interface FormatBudget {
  left: number;
  /** A table that would fit a fresh budget was left as written: build again. */
  deferred?: boolean;
}

/**
 * After a build whose budget deferred a table, asks for another in a later task
 * (`bump` makes the next build miss its memo). Each build formats a budget's
 * worth more, so the tables are all formatted without one long redraw.
 */
export function laterBuild(metaKey: PluginKey, bump: () => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return (view: EditorView, deferred: boolean): void => {
    if (!deferred || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (view.isDestroyed) return;
      bump();
      redrawPlugin(view, metaKey, {});
    }, 0);
  };
}

/** The body every block sits in: marks a style sets on `body` reach every table. */
const BODY: StyleElement = { type: "body", classes: [] };

const NO_RULES: readonly NumberRule[] = [];

/** What matching every rule once against one cell costs, by its selectors' sizes. */
function rulesWeight(
  rules: readonly NumberRule[],
  t: TableView,
  outer: readonly StyleElement[],
  levels: number,
): number {
  let most = t.classes.length;
  for (const el of outer) most = Math.max(most, el.classes?.length ?? 0);
  for (const row of t.body) most = Math.max(most, row.classes.length);
  for (const col of t.columns) most = Math.max(most, col.classes.length);
  let weight = 0;
  for (const r of rules) {
    weight += 1 + levels;
    for (const c of r.chain) weight += 1 + c.classes.length * Math.max(most, 1);
  }
  return weight;
}

/** The ids and classes some rule names: an element's others can match nothing. */
interface Named {
  ids: Set<string>;
  classes: Set<string>;
}

const namedCache = new WeakMap<readonly NumberRule[], Named>();

function namedBy(rules: readonly NumberRule[]): Named {
  let hit = namedCache.get(rules);
  if (!hit) {
    hit = { ids: new Set(), classes: new Set() };
    for (const r of rules) {
      for (const c of r.chain) {
        if (c.id !== undefined) hit.ids.add(c.id);
        for (const k of c.classes) hit.classes.add(k);
      }
    }
    namedCache.set(rules, hit);
  }
  return hit;
}

/** A row as the rules can see it: only the id and classes some rule names. */
function trOf(row: TableRowView, named: Named): StyleElement {
  const id = row.id !== undefined && named.ids.has(row.id) ? row.id : undefined;
  return { type: "tr", id, classes: row.classes.filter((k) => named.classes.has(k)) };
}

function cellKey(tr: StyleElement, col: number): string {
  return `${tr.id ?? ""}\u0001${(tr.classes ?? []).join("\u0000")}\u0001${col}`;
}

/**
 * The number format of each (row, number column) the table has, resolved once
 * per distinct row id and classes that a rule names, or null when that would
 * cost more than the budget has left.
 */
function formatsFor(
  t: TableView,
  rules: readonly NumberRule[],
  outer: readonly StyleElement[],
  budget: FormatBudget,
): Map<string, NumberFormat> | null {
  const named = namedBy(rules);
  const wanted = new Map<string, { tr: StyleElement; col: number }>();
  for (const row of t.body) {
    const tr = trOf(row, named);
    for (const cell of row.cells) {
      if (cell.numberRaw !== undefined) wanted.set(cellKey(tr, cell.col), { tr, col: cell.col });
    }
  }
  // Each resolve visits every rule for each of 3 marks at each level, at worst, and
  // a visit costs its chain, its classes against the elements' and the ancestors.
  const levels = outer.length + 4;
  const cost = wanted.size * 3 * levels * rulesWeight(rules, t, outer, levels);
  if (cost > budget.left) {
    // One that no budget could hold stays as written; asking again would loop.
    if (cost <= MAX_FORMAT_WORK) budget.deferred = true;
    return null;
  }
  budget.left -= cost;
  const table: StyleElement = { type: "table", id: t.id, classes: t.classes };
  const out = new Map<string, NumberFormat>();
  for (const [key, { tr, col }] of wanted) {
    const td: StyleElement = { type: "td", classes: t.columns[col]?.classes ?? [] };
    out.set(key, resolveNumberFormat(rules, td, [BODY, ...outer, table, tr]));
  }
  return out;
}

function elSig(el: StyleElement): string {
  return `${el.type}\u0001${el.id ?? ""}\u0001${(el.classes ?? []).join("\u0000")}`;
}

/** The number cells' shown text and the widget's key, cached by node, rules and place. */
function drawnFor(
  node: PmNode,
  t: TableView,
  rules: readonly NumberRule[],
  outer: readonly StyleElement[],
  budget: FormatBudget,
): Drawn {
  const place = outer.map(elSig).join(" ");
  const hit = drawnCache.get(node);
  if (hit && hit.rules === rules && hit.outer === place) return hit;
  let id = nodeIds.get(node);
  if (id === undefined) {
    id = nextId++;
    nodeIds.set(node, id);
  }
  const shown = new Map<TableCellView, string>();
  const sigs: string[] = [];
  const formats = formatsFor(t, rules, outer, budget);
  if (formats) {
    const named = namedBy(rules);
    for (const row of t.body) {
      const tr = trOf(row, named);
      for (const cell of row.cells) {
        if (cell.numberRaw === undefined || cell.decimals === undefined) continue;
        const f = formats.get(cellKey(tr, cell.col)) ?? DEFAULT_NUMBER_FORMAT;
        const text = formatNumber(cell.numberRaw, cell.decimals, f);
        if (text === null) continue;
        shown.set(cell, text);
        sigs.push(formatSig(f));
      }
    }
  }
  const drawn = { rules, outer: place, key: `table:${id}:${sigs.join("\u0001")}`, shown };
  // A table the budget refused is not kept, and the budget is marked deferred: the
  // plugin builds again on its own, where tables already worked out cost nothing,
  // so a hostile style's tables are formatted a budget's worth per build.
  if (formats) drawnCache.set(node, drawn);
  return drawn;
}

function cellEl(
  cell: TableCellView,
  shown: string | undefined,
  numeric: boolean,
  pressAt: (e: MouseEvent, at: number) => void,
): HTMLElement {
  const el = document.createElement(cell.header ? "th" : "td");
  if (cell.scope) el.setAttribute("scope", cell.scope);
  if (cell.colspan > 1) el.colSpan = cell.colspan;
  if (cell.rowspan > 1) el.rowSpan = cell.rowspan;
  if (cell.align) el.style.textAlign = cell.align;
  // A number column lines up at the end, formatted or shown as written alike.
  else if (numeric) el.style.textAlign = "end";
  // A grouped amount never breaks at a group space: it would read as two numbers.
  if (shown !== undefined) el.style.whiteSpace = "nowrap";
  el.textContent = shown ?? cell.text;
  el.addEventListener("mousedown", (e) => pressAt(e, cell.at));
  return el;
}

function rowEl(
  row: TableRowView,
  t: TableView,
  drawn: Drawn,
  pressAt: (e: MouseEvent, at: number) => void,
): HTMLElement {
  const tr = document.createElement("tr");
  // A link to `#id` finds the row by this (Editor.svelte), only while it is drawn.
  if (row.id) tr.setAttribute("data-pmd-id", row.id);
  for (const cell of row.cells) {
    const numeric = !cell.header && t.columns[cell.col]?.type === "number";
    tr.append(cellEl(cell, drawn.shown.get(cell), numeric, pressAt));
  }
  return tr;
}

function tableEl(
  t: TableView,
  drawn: Drawn,
  pressAt: (e: MouseEvent, at: number) => void,
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "pmd-table-wrap";
  wrap.contentEditable = "false";
  const table = document.createElement("table");
  table.className = "pmd-table";
  if (t.caption !== undefined) {
    const cap = document.createElement("caption");
    cap.textContent = t.caption;
    cap.style.captionSide = t.captionSide;
    table.append(cap);
  }
  const thead = document.createElement("thead");
  for (const row of t.head) thead.append(rowEl(row, t, drawn, pressAt));
  const tbody = document.createElement("tbody");
  for (const row of t.body) tbody.append(rowEl(row, t, drawn, pressAt));
  table.append(thead, tbody);
  wrap.append(table);
  // A press on the caption or the table's borders puts the caret at the block's start;
  // a cell's own press has already moved it. One on the wrap itself is on its
  // scrollbar (a wide table), which must scroll, not show the source.
  wrap.addEventListener("mousedown", (e) => {
    if (!e.defaultPrevented && e.target !== wrap) pressAt(e, 0);
  });
  return wrap;
}

/**
 * Decorations for one raw paragraph that reads as a table, or false when it
 * does not (then it is drawn as any raw paragraph is). `shown` is whether its
 * source shows: the local selection, an annotation or a find match is in it. `outerOf` gives what the block sits inside, outermost first
 * (`tableOuters`), asked only for a drawn table with a number column and rules.
 */
export function decorateTable(
  node: PmNode,
  pos: number,
  shown: boolean,
  rules: readonly NumberRule[],
  outerOf: () => readonly StyleElement[],
  budget: FormatBudget,
  metaKey: PluginKey,
  out: Decoration[],
): boolean {
  const end = pos + node.nodeSize;
  // While shown the block is read by its grammar alone: it is being edited, and
  // parsing every cell on each keystroke would cost a big table's typing.
  const t = shown ? null : tableViewOf(node);
  if (!t) {
    // Shown, or a table the drawing leaves as source (past the caps, an odd shape):
    // the source, in mono, still a link target by the directive's id.
    const el = rawTableOf(node);
    if (!el) return false;
    const idAttr = el.id ? { "data-pmd-id": el.id } : {};
    out.push(Decoration.node(pos, end, { class: "pmd-table-source", ...idAttr }));
    return true;
  }
  const idAttr = t.id ? { "data-pmd-id": t.id } : {};
  const start = pos + 1;
  const last = start + node.content.size;
  out.push(Decoration.node(pos, end, { class: "pmd-table-drawn", ...idAttr }));
  out.push(Decoration.inline(start, last - 1, { class: "pmd-hide" }));
  out.push(Decoration.inline(last - 1, last, { class: "pmd-anchor" }));
  // Only a table with a number column asks where it sits: that reads the document.
  const numbered = rules.length > 0 && t.columns.some((c) => c.type === "number");
  const drawn = drawnFor(node, t, numbered ? rules : NO_RULES, numbered ? outerOf() : [], budget);
  const make = (view: EditorView, getPos: () => number | undefined) => {
    const pressAt = (e: MouseEvent, at: number) => {
      if (e.button !== 0) return;
      const p = getPos();
      if (p === undefined || view.isDestroyed) return;
      e.preventDefault();
      view.focus();
      const target = Math.min(p + at, view.state.doc.content.size);
      // Shift extends the selection from its anchor to the pressed cell's source.
      // Only a text selection's anchor is in text (Select All's or a node's is not).
      const sel = view.state.selection;
      const anchor = e.shiftKey && sel instanceof TextSelection ? sel.anchor : target;
      const caret = TextSelection.create(view.state.doc, anchor, target); // selection-ok: a collapsed caret on a press; a shift-press extends the user's own selection to the cell
      // The press never reaches the view's own mousedown (stopEvent), so no hold is
      // taken; any left over is let go in the same step so the source shows at once.
      // The source replaces the drawing, so the caret's line may move off screen.
      const tr = view.state.tr.setSelection(caret).setMeta(metaKey, { held: false }); // selection-ok: a collapsed caret, on the user's press
      view.dispatch(tr.scrollIntoView());
    };
    return tableEl(t, drawn, pressAt);
  };
  out.push(
    Decoration.widget(start, make, {
      side: -1,
      ignoreSelection: true,
      marks: [],
      key: drawn.key,
      stopEvent: () => true,
    }),
  );
  return true;
}
