import type { AlignType, Table } from "mdast";
import type * as Y from "yjs";

/**
 * A table's separator line, `|:---|:---:|`, as its file spells it. Markdown gives the
 * spelling no meaning, so the tree has no place for it, and a save wrote every one as
 * `| :- | :-: |`. The reader notes the line on the table (`noteSeparators`, `md-tree.ts`),
 * the document carries it beside the columns' alignment, and a save puts it back while
 * it still says what the columns do. A table's `data` holds this and nothing else: the
 * `.pmd` reader drops it whole (`dropSeparators`).
 */
declare module "mdast" {
  interface TableData {
    separator?: string;
  }
}

/** Nothing but a separator line: an attribute can hold anything. */
const SEPARATOR = /^\|(?:[ \t]*:?-+:?[ \t]*\|)+$/;
const meaning = (line: string): string => line.replace(/[ \t]+/g, "").replace(/-+/g, "-");

/**
 * Is `kept` the line `written` spelled another way? Judged by the line the writer made,
 * never by the tree: it alone has a cell for every column the other rows need.
 */
export function respells(kept: string, written: string): boolean {
  return SEPARATOR.test(kept) && SEPARATOR.test(written) && meaning(kept) === meaning(written);
}

/** `written`, a table as GFM writes one, with the separator line `node` came with. */
export function withSeparator(written: string, node: Table): string {
  const kept = node.data?.separator;
  const [head, line, ...rows] = written.split("\n");
  if (kept === undefined || line === undefined || !respells(kept, line)) return written;
  return [head, kept, ...rows].join("\n");
}

/** What a table holds beside its rows, put on its element. The alignment is JSON, as the editor has it. */
export function setTableAttributes(el: Y.XmlElement, node: Table): void {
  el.setAttribute("align", JSON.stringify(node.align ?? []));
  if (node.data?.separator) el.setAttribute("separator", node.data.separator);
}

/** The same read back. An alignment that is missing or no JSON is none. */
export function tableAttributes(el: Y.XmlElement): Pick<Table, "align" | "data"> {
  let align: AlignType[] = [];
  try {
    const parsed: unknown = JSON.parse(el.getAttribute("align") || "[]");
    if (Array.isArray(parsed)) align = parsed;
  } catch {
    // None, then.
  }
  const separator: unknown = el.getAttribute("separator");
  return typeof separator === "string" ? { align, data: { separator } } : { align };
}
