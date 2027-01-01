import type { Node as PmNode } from "@tiptap/pm/model";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";
import { parseAttrBlock } from "../../../shared/pmd/attrs";
import { readHeadingAttrs, readMarker, type Span, scanRawRun } from "../../../shared/pmd/view";

/**
 * The names in a `.pmd` body that must be used once: a field's, a check box's,
 * an id, and a choice's name with its value. One used twice leaves the whole
 * file without pages (SPEC 3.2, 3.3), so what the editor adds or pastes takes
 * a free one.
 */
export interface Named {
  kind: "field" | "choice" | "id";
  name: string;
  /** A choice's value. */
  value: string;
  /** The item in its attribute block: `name=x`, or `#x`. */
  at: Span;
}

const KINDS: Record<string, Named["kind"]> = { field: "field", check: "field", choice: "choice" };

/** What the attribute block at `from` names; `directive` is what it is on. */
function inBlock(text: string, from: number, directive: string | undefined): Named[] {
  const items = parseAttrBlock(text, from)?.items ?? [];
  const kind = directive === undefined ? undefined : KINDS[directive];
  const value = items.find((x) => x.kind === "pair" && x.key === "value")?.value ?? "";
  return items.flatMap((x): Named[] => {
    const at = { from: x.start, to: x.end };
    if (x.kind === "id") return [{ kind: "id", name: x.key, value: "", at }];
    return kind && x.kind === "pair" && x.key === "name"
      ? [{ kind, name: x.value, value, at }]
      : [];
  });
}

const shifted = (found: Named[], by: number): Named[] =>
  found.map((n) => ({ ...n, at: { from: n.at.from + by, to: n.at.to + by } }));

/** Each name in a raw run, inside a directive's brackets too. */
export function namesInRun(text: string): Named[] {
  const heading = readHeadingAttrs(text);
  if (heading) return inBlock(text, 0, undefined);
  return scanRawRun(text).flatMap((p) => {
    if (p.kind !== "directive") return [];
    const { content } = p;
    return [
      ...(content ? shifted(namesInRun(text.slice(content.from, content.to)), content.from) : []),
      ...(p.attrs ? inBlock(text, p.attrs.from, p.name) : []),
    ];
  });
}

/** An attribute block after a table row's last pipe. */
const ROW_BLOCK = /\|[ \t]*(\{[^|\n]*\})[ \t]*$/gm;

/** Each name in a raw block: on its marker line, in its text (a table's cells), and on a table's rows. */
function namesInBlock(text: string): Named[] {
  const nl = text.indexOf("\n");
  const marker = readMarker(nl === -1 ? text : text.slice(0, nl));
  const body = marker ? (nl === -1 ? text.length : nl) : 0;
  const own =
    marker && marker.kind !== "close" && marker.attrs
      ? inBlock(text, marker.attrs.from, undefined)
      : [];
  const rows = [...text.slice(body).matchAll(ROW_BLOCK)].flatMap((m) =>
    inBlock(text, body + m.index + m[0].indexOf("{"), undefined),
  );
  return [...own, ...shifted(namesInRun(text.slice(body)), body), ...rows];
}

/** Text that is source: an inline construct of a `.pmd`, or several side by side. */
export const isRun = (n: PmNode): boolean =>
  n.isText && n.marks.some((m) => m.type.name === RAW_MARKDOWN_MARK);

/** Every name in the document, with its place there. */
export function namesIn(doc: PmNode): Named[] {
  const out: Named[] = [];
  doc.descendants((node, pos) => {
    if (isRun(node)) out.push(...shifted(namesInRun(node.text ?? ""), pos));
    if (!node.isTextblock || !node.attrs.markdownHtml) return true;
    const text = node.textBetween(0, node.content.size, "\n", "\n");
    out.push(...shifted(namesInBlock(text), pos + 1));
    return false;
  });
  return out;
}

/** `name`, or the next of its kind that is free: `who`, `who-2`; `field-1`, `field-2`. */
export function freeName(name: string, used: ReadonlySet<string>): string {
  if (!used.has(name)) return name;
  const m = /^(.*)-(\d{1,6})$/.exec(name);
  const stem = m ? m[1] : name;
  let n = m ? Number(m[2]) + 1 : 2;
  while (used.has(`${stem}-${n}`)) n++;
  return `${stem}-${n}`;
}
