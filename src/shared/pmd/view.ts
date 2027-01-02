/**
 * What the editor draws over a `.pmd` body's raw source (SPEC 3.1–3.4).
 *
 * The reader keeps everything Tandem has no editor node for as raw text: a
 * directive's marker lines as raw paragraphs, and an inline directive, an
 * image or a heading's attribute block as a raw run (ADR-042). The editor
 * draws those as what they mean and leaves the text alone, so the save path,
 * the comment remap and every offset are untouched. This module is the pure
 * half: given the text of a raw paragraph or run, where each part of the
 * construct is. Offsets are into the string it is given.
 */

import { type AttrBlock, attrId, attrValue, parseAttrBlock } from "./attrs.js";
import { isCloserLine, isDirectiveOpen, isLeafDirective } from "./block-starts.js";
import { clearHtmlCache, matchAutolink, matchInlineHtml } from "./html.js";
import { clearSpanCache, matchBracket, matchTarget } from "./inline-spans.js";
import { PMD_ASSET_ID } from "./view-data.js";

/** A span of a string, `from` inclusive and `to` exclusive. */
export interface Span {
  from: number;
  to: number;
}

export type Marker =
  | {
      kind: "open" | "leaf";
      name: string;
      id?: string;
      classes?: string[];
      lang?: string;
      nameAt: Span;
      attrs?: Span;
    }
  | { kind: "close" };

/**
 * A raw paragraph's text read as a directive marker line, or null. The text
 * is one line as the reader kept it: relative to its container, with up to
 * three columns of indentation before the colons.
 */
export function readMarker(text: string): Marker | null {
  if (text.includes("\n")) return null;
  if (isCloserLine(text)) return { kind: "close" };
  const open = isDirectiveOpen(text);
  const m = open ?? isLeafDirective(text);
  if (!m) return null;
  const name = m[1];
  const nameFrom = text.indexOf(name, text.indexOf(":"));
  const attrSrc = m[2];
  const block = attrSrc === undefined ? null : parseAttrBlock(attrSrc, 0);
  const attrsFrom = attrSrc === undefined ? -1 : text.length - attrSrc.length;
  return {
    kind: open ? "open" : "leaf",
    name,
    id: block ? attrId(block) : undefined,
    classes: block ? attrClasses(block) : undefined,
    lang: block ? attrValue(block, "lang") : undefined,
    nameAt: { from: nameFrom, to: nameFrom + name.length },
    attrs: attrsFrom === -1 ? undefined : { from: attrsFrom, to: text.length },
  };
}

/**
 * Pair the markers of one container's children, as the reader does: a stack,
 * opened by an opener and closed by the next closer that is not taken. Each
 * entry is the marker of that child, or null for an ordinary block.
 *
 * Returns, for each child, the directives it sits inside (outermost first)
 * and, for a marker, whether it found its partner. An opener with no closer
 * runs to the end of the container (the reader reads it so); a closer with
 * nothing open is a stray and pairs with nothing.
 */
export interface PairedChild {
  inside: { name: string; index: number }[];
  paired: boolean;
  /** The child that holds the other end, for an opener and a closer that found each other. */
  partner?: number;
}

export function pairMarkers(markers: (Marker | null)[]): PairedChild[] {
  const out: PairedChild[] = markers.map(() => ({ inside: [], paired: false }));
  const stack: { name: string; index: number }[] = [];
  markers.forEach((m, i) => {
    if (m?.kind === "close") {
      const open = stack.pop();
      if (open) {
        out[open.index].paired = true;
        out[open.index].partner = i;
        out[i].paired = true;
        out[i].partner = open.index;
        out[i].inside = [...stack];
      }
      return;
    }
    out[i].inside = [...stack];
    if (m?.kind === "leaf") out[i].paired = true;
    if (m?.kind === "open") stack.push({ name: m.name, index: i });
  });
  // An unclosed opener still holds what follows it; it is drawn, not hidden.
  for (const open of stack) out[open.index].paired = true;
  return out;
}

/** One construct found in a raw run. */
export type RawPart =
  | {
      kind: "directive";
      name: string;
      at: Span;
      /** The content between the brackets, if the directive has some. */
      content?: Span;
      attrs?: Span;
      id?: string;
      of?: string;
      lang?: string;
      fieldName?: string;
      value?: string;
    }
  | { kind: "image"; at: Span; alt: Span; url: string; assetId?: string }
  | { kind: "attrs"; at: Span; id?: string; classes?: string[] };

const NAME = /[a-z][a-z0-9-]*/y;

function attrClasses(block: AttrBlock): string[] {
  return block.items.filter((x) => x.kind === "class").map((x) => x.key);
}

function attrsAt(s: string, i: number): AttrBlock | null {
  return s[i] === "{" ? parseAttrBlock(s, i) : null;
}

function directiveAt(s: string, i: number): RawPart | null {
  if (s[i] !== ":" || (i > 0 && /[A-Za-z0-9:]/.test(s[i - 1]))) return null;
  NAME.lastIndex = i + 1;
  const m = NAME.exec(s);
  if (!m) return null;
  let j = i + 1 + m[0].length;
  let content: Span | undefined;
  if (s[j] === "[") {
    const close = matchBracket(s, j);
    if (close === -1) return null;
    content = { from: j + 1, to: close };
    j = close + 1;
  }
  const block = attrsAt(s, j);
  if (!content && !block) return null;
  return {
    kind: "directive",
    name: m[0],
    at: { from: i, to: block ? block.end : j },
    content,
    ...(block ? directiveAttrs(block, j) : {}),
  };
}

/** What a directive's attribute block says, for the parts the editor draws. */
function directiveAttrs(block: AttrBlock, from: number) {
  return {
    attrs: { from, to: block.end },
    id: attrId(block),
    of: attrValue(block, "of"),
    lang: attrValue(block, "lang"),
    fieldName: attrValue(block, "name"),
    value: attrValue(block, "value"),
  };
}

function imageAt(s: string, i: number): RawPart | null {
  if (s[i] !== "!" || s[i + 1] !== "[") return null;
  const close = matchBracket(s, i + 1);
  if (close === -1 || s[close + 1] !== "(") return null;
  const target = matchTarget(s, close + 1);
  if (!target) return null;
  const id = target.url.startsWith("asset:") ? target.url.slice("asset:".length) : "";
  return {
    kind: "image",
    at: { from: i, to: target.end },
    alt: { from: i + 2, to: close },
    url: target.url,
    assetId: PMD_ASSET_ID.test(id) ? id : undefined,
  };
}

/** End of the autolink or inline HTML at `i` (a `<`), or -1. */
function htmlOrAutolinkEnd(s: string, i: number): number {
  return matchAutolink(s, i)?.end ?? matchInlineHtml(s, i);
}

/**
 * The constructs in one raw run's text, in order. Adjacent raw runs reach
 * the editor as one text node, so the scan walks the whole string; text that
 * is no construct (inline HTML, a stray bracket) is left out and stays shown.
 */
export function scanRawRun(s: string): RawPart[] {
  const parts: RawPart[] = [];
  try {
    let i = 0;
    while (i < s.length) {
      // An autolink or inline HTML is skipped whole, as the reader does: a
      // `:mark[x]` inside a tag's attribute value is not a construct.
      const skip = s[i] === "<" ? htmlOrAutolinkEnd(s, i) : -1;
      if (skip > i) {
        i = skip;
        continue;
      }
      const part = directiveAt(s, i) ?? imageAt(s, i);
      if (part) {
        parts.push(part);
        i = part.at.to;
      } else {
        i++;
      }
    }
  } finally {
    // `matchBracket` and `matchTarget` cache runs per string, as `parseInlines` does.
    clearSpanCache();
    clearHtmlCache();
  }
  return parts;
}

/**
 * A heading's attribute block, when it is the whole of the raw run: `{#id .x}`.
 * The reader keeps it as the heading's last raw run (blocks.ts).
 */
export function readHeadingAttrs(s: string): RawPart | null {
  const block = attrsAt(s, 0);
  if (!block || block.end !== s.length) return null;
  return {
    kind: "attrs",
    at: { from: 0, to: s.length },
    id: attrId(block),
    classes: attrClasses(block),
  };
}
