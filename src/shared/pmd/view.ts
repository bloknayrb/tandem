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

import { type AttrBlock, attrClasses, attrId, attrValue, parseAttrBlock } from "./attrs.js";
import { directiveLine } from "./block-starts.js";
import { type Goal, type Piece, readPieces } from "./inline-pieces.js";
import { NO_REFS } from "./refs.js";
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
  const line = directiveLine(text);
  if (!line || line.kind === "bad" || line.kind === "text") return null;
  if (line.kind === "close") return { kind: "close" };
  const { kind, name, attrs } = line;
  const from = text.indexOf(name);
  return {
    kind,
    name,
    id: attrs ? attrId(attrs) : undefined,
    classes: attrs ? attrClasses(attrs) : undefined,
    lang: attrs ? attrValue(attrs, "lang") : undefined,
    nameAt: { from, to: from + name.length },
    attrs: attrs ? { from: attrs.start, to: attrs.end } : undefined,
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
}

export function pairMarkers(markers: (Marker | null)[]): PairedChild[] {
  const out: PairedChild[] = markers.map(() => ({ inside: [], paired: false }));
  const stack: { name: string; index: number }[] = [];
  markers.forEach((m, i) => {
    if (m?.kind === "close") {
      const open = stack.pop();
      if (open) {
        out[open.index].paired = true;
        out[i].paired = true;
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
  | { kind: "image"; at: Span; alt: Span; assetId?: string }
  | { kind: "attrs"; at: Span; id?: string; classes?: string[] };

/** What a directive's attribute block says, for the parts the editor draws. */
function directiveAttrs(block: AttrBlock) {
  return {
    attrs: { from: block.start, to: block.end },
    id: attrId(block),
    of: attrValue(block, "of"),
    lang: attrValue(block, "lang"),
    fieldName: attrValue(block, "name"),
    value: attrValue(block, "value"),
  };
}

function directivePart(name: string, attrs: AttrBlock | null, at: Span, content?: Span): RawPart {
  return { kind: "directive", name, at, content, ...(attrs ? directiveAttrs(attrs) : {}) };
}

function imagePart(goal: Goal, at: Span, alt: Span): RawPart {
  // The case of a scheme makes no difference, and the case of an id does.
  const id = /^asset:/i.test(goal.url) ? goal.url.slice("asset:".length) : "";
  return { kind: "image", at, alt, assetId: PMD_ASSET_ID.test(id) ? id : undefined };
}

/**
 * The constructs in one raw run's text, in order. Adjacent raw runs reach
 * the editor as one text node, so the scan reads the whole string; text that
 * is no construct (inline HTML, a stray bracket) is left out and stays shown.
 * Of one in another, the outer one; with `nested`, the directives in a
 * directive's text too, each after the ones it holds.
 */
export function scanRawRun(s: string, nested = false): RawPart[] {
  const parts: RawPart[] = [];
  const open: Piece[] = [];
  let images = 0;
  let directives = 0;
  const shows = () => images === 0 && (nested || directives === 0);
  for (const piece of readPieces(s, NO_REFS).pieces) {
    if (piece.kind === "directive" && shows()) {
      parts.push(directivePart(piece.name, piece.attrs, { from: piece.at, to: piece.end }));
    } else if (piece.kind === "start") {
      open.push(piece);
      if (piece.image) images++;
      else if (s[piece.at] === ":") directives++;
    } else if (piece.kind === "end") {
      const start = open.pop() as Piece;
      const at = { from: start.at, to: piece.end };
      const inner = { from: start.end, to: piece.at };
      const { closed } = piece;
      if (closed.type === "image") images--;
      if (closed.type === "directive") directives--;
      if (closed.type === "link" || !shows()) continue;
      if (closed.type === "image") parts.push(imagePart(closed.goal, at, inner));
      else parts.push(directivePart(closed.name, closed.attrs, at, inner));
    }
  }
  return parts;
}

/**
 * A heading's attribute block, when it is the whole of the raw run: `{#id .x}`.
 * The reader keeps it as the heading's last raw run (blocks.ts).
 */
export function readHeadingAttrs(s: string): RawPart | null {
  const block = parseAttrBlock(s, 0);
  if (!block || block.end !== s.length) return null;
  return {
    kind: "attrs",
    at: { from: 0, to: s.length },
    id: attrId(block),
    classes: attrClasses(block),
  };
}
