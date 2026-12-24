/**
 * Who wrote what, carried across a change of content (#1517).
 *
 * A reload replaces every Yjs item, so the anchors of the authorship colours
 * and of the recorded direct edits all die with the text they sat on. Here both
 * are read as positions before the content goes, and written again on the new
 * content, wherever their text is still there. Text that changed keeps no
 * colour: this never guesses.
 */

import * as Y from "yjs";
import { Y_MAP_AUTHORSHIP, Y_MAP_DIRECT_EDITS } from "../../shared/constants.js";
import { anchorsFor, createLocator } from "../../shared/direct-edits/locate.js";
import type { DirectEditRecord } from "../../shared/direct-edits/record.js";
import { toFlatOffset } from "../../shared/positions/types.js";
import { childrenOf, elementOffsetToRelPos } from "../../shared/positions/ydoc.js";
import type { AuthorshipRange } from "../../shared/types.js";
import { collectBlocks, extractText } from "../mcp/document-model.js";
import { directEditsOf } from "./direct-edits.js";
import {
  applyRemap,
  captureRemapInput,
  type Hunk,
  lineHunks,
  type ReloadRemap,
  type RemapInput,
} from "./reload-remap.js";

/** One author's stretch of the flat text. */
export interface AuthorSpan extends Pick<AuthorshipRange, "id" | "author" | "timestamp"> {
  from: number;
  to: number;
}

export interface Attribution {
  text: string;
  spans: AuthorSpan[];
  edits: DirectEditRecord[];
}

interface TextBlock {
  element: Y.XmlElement;
  from: number;
  to: number;
}

/** Every text block with its flat offsets. Child lists are read once each: `get(i)` walks. */
function textBlocks(doc: Y.Doc): TextBlock[] {
  const lists = new Map<Y.XmlFragment, (Y.XmlElement | Y.XmlText)[]>();
  const child = (parent: Y.XmlFragment, index: number) => {
    let children = lists.get(parent);
    if (!children) lists.set(parent, (children = childrenOf(parent)));
    return children[index] as Y.XmlElement;
  };
  const root = doc.getXmlFragment("default");
  return collectBlocks(doc).map(({ path, from, to }) => ({
    element: path.reduce<Y.XmlFragment>(child, root) as Y.XmlElement,
    from,
    to,
  }));
}

/** Where each Y.XmlText starts in the flat text. */
function textStarts(blocks: TextBlock[]): Map<unknown, number> {
  const starts = new Map<unknown, number>();
  for (const { element, from } of blocks) {
    let at = from;
    for (const child of childrenOf(element)) {
      starts.set(child, at);
      at += child instanceof Y.XmlText ? child.length : 1;
    }
  }
  return starts;
}

function flatOf(doc: Y.Doc, starts: Map<unknown, number>, relative: unknown): number | null {
  try {
    const position = Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(relative),
      doc,
    );
    const start = position ? starts.get(position.type) : undefined;
    return position && start !== undefined ? start + position.index : null;
  } catch {
    return null; // The anchor is from a content this document no longer holds.
  }
}

function isAuthorship(raw: unknown): raw is AuthorshipRange {
  const entry = raw as Partial<AuthorshipRange> | null | undefined;
  return (
    (entry?.author === "user" || entry?.author === "claude") &&
    typeof entry.timestamp === "number" &&
    typeof entry.range?.from === "number" &&
    typeof entry.range.to === "number"
  );
}

/** Read colours and direct edits off the content that is about to go. */
export function captureAttribution(doc: Y.Doc): Attribution {
  const starts = textStarts(textBlocks(doc));
  const spans: AuthorSpan[] = [];
  doc.getMap(Y_MAP_AUTHORSHIP).forEach((raw, id) => {
    if (!isAuthorship(raw)) return;
    const { author, timestamp, range, relRange } = raw;
    const from = relRange ? flatOf(doc, starts, relRange.fromRel) : range.from;
    const to = relRange ? flatOf(doc, starts, relRange.toRel) : range.to;
    if (from !== null && to !== null && from < to) spans.push({ id, author, timestamp, from, to });
  });
  return { text: extractText(doc), spans, edits: directEditsOf(doc) };
}

/** The parts of a span outside every changed region, where they are in the new text. */
export function survivingParts(span: AuthorSpan, hunks: readonly Hunk[]): AuthorSpan[] {
  const parts: AuthorSpan[] = [];
  let from = span.from;
  let shift = 0;
  const keep = (to: number) => {
    if (from < to) parts.push({ ...span, from: from + shift, to: to + shift });
  };
  for (const hunk of hunks) {
    if (hunk.oldFrom >= span.to) break;
    keep(hunk.oldFrom);
    from = Math.max(from, hunk.oldTo);
    shift = hunk.newTo - hunk.oldTo;
  }
  keep(span.to);
  return parts;
}

/** `span` cut at the text blocks it covers, as entries anchored in each. */
function entriesFor(span: AuthorSpan, blocks: TextBlock[]): AuthorshipRange[] {
  let low = 0;
  for (let high = blocks.length; low < high; ) {
    const middle = (low + high) >> 1;
    if (blocks[middle].to <= span.from) low = middle + 1;
    else high = middle;
  }
  const entries: AuthorshipRange[] = [];
  for (let i = low; i < blocks.length && blocks[i].from < span.to; i++) {
    const block = blocks[i];
    const from = Math.max(span.from, block.from);
    const to = Math.min(span.to, block.to);
    if (from >= to) continue;
    const fromRel = elementOffsetToRelPos(block.element, from - block.from, 0);
    const toRel = elementOffsetToRelPos(block.element, to - block.from, -1);
    if (!fromRel || !toRel) continue;
    entries.push({
      id: span.id,
      author: span.author,
      range: { from: toFlatOffset(from), to: toFlatOffset(to) },
      relRange: { fromRel, toRel },
      timestamp: span.timestamp,
    });
  }
  return entries;
}

/**
 * Replace the document's colours and direct edits with these, on the content it
 * has now. `spans` are positions in that content; edits are looked for by what
 * they left, and one whose text is not there any more is dropped. Call it
 * inside a transaction with a server origin.
 */
export function writeAttribution(
  doc: Y.Doc,
  spans: readonly AuthorSpan[],
  edits: readonly DirectEditRecord[],
): void {
  const colours = doc.getMap(Y_MAP_AUTHORSHIP);
  for (const key of [...colours.keys()]) colours.delete(key);
  const blocks = textBlocks(doc);
  const pieces = new Map<string, number>();
  for (const span of spans) {
    for (const entry of entriesFor(span, blocks)) {
      // The pieces of one entry keep its id with `#n` after it, as the editor's splits do.
      const n = pieces.get(entry.id) ?? 0;
      pieces.set(entry.id, n + 1);
      const id = n === 0 ? entry.id : `${entry.id}#${n}`;
      colours.set(id, { ...entry, id });
    }
  }

  const map = doc.getMap(Y_MAP_DIRECT_EDITS);
  for (const key of [...map.keys()]) map.delete(key);
  const locate = createLocator(doc);
  for (const edit of edits) {
    const place = locate(edit);
    if (place) map.set(edit.id, { ...edit, anchors: anchorsFor(place) });
  }
}

/** Put what was captured on the content that replaced it. */
export function applyAttribution(doc: Y.Doc, { text, spans, edits }: Attribution): void {
  if (spans.length === 0 && edits.length === 0) return;
  const hunks = spans.length > 0 ? lineHunks(text, extractText(doc)) : [];
  writeAttribution(
    doc,
    spans.flatMap((span) => survivingParts(span, hunks)),
    edits,
  );
}

// ---------------------------------------------------------------------------
// A content swap: annotations (`reload-remap.ts`) and attribution together
// ---------------------------------------------------------------------------

export interface SwapInput {
  remap: RemapInput;
  attribution: Attribution | null;
}

function guarded<T>(what: string, run: () => T): T | null {
  try {
    return run();
  } catch (err) {
    console.error("[attribution] Could not %s; colours are not carried over:", what, err);
    return null;
  }
}

/** Read everything anchored in the content, while it is still there. */
export function captureForSwap(doc: Y.Doc, filePath: string): SwapInput {
  const attribution = guarded("read who wrote what", () => captureAttribution(doc));
  return { remap: captureRemapInput(doc, filePath), attribution };
}

/** Anchor it again in the content that replaced it. */
export function applyAfterSwap(doc: Y.Doc, { remap, attribution }: SwapInput): ReloadRemap {
  if (attribution) guarded("write who wrote what", () => applyAttribution(doc, attribution));
  return applyRemap(doc, remap);
}
