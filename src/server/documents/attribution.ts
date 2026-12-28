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
import {
  anchorsFor,
  createCopyFinder,
  createLocator,
  surroundings,
} from "../../shared/direct-edits/locate.js";
import { type DirectEditRecord, directEditsOf } from "../../shared/direct-edits/record.js";
import { toFlatOffset } from "../../shared/positions/types.js";
import { childrenOf, elementOffsetToRelPos } from "../../shared/positions/ydoc.js";
import { type AuthorshipRange, isAuthorshipAuthor } from "../../shared/types.js";
import { pieceId } from "../../shared/utils.js";
import { collectBlocks, extractText } from "../mcp/document-model.js";
import {
  applyRemap,
  captureRemapInput,
  lineHunks,
  type ReloadRemap,
  type RemapInput,
} from "./reload-remap.js";
import type { Hunk } from "./touched-hunks.js";

/** One author's stretch of the flat text. */
export interface AuthorSpan extends Pick<AuthorshipRange, "id" | "author" | "timestamp"> {
  from: number;
  to: number;
}

/**
 * A direct edit read off content that is about to go, without its anchors.
 * `copy` says which of the places reading like it was the edit, when it had one.
 */
export interface CapturedEdit {
  record: DirectEditRecord;
  copy?: { index: number; of: number };
}

export interface Attribution {
  text: string;
  spans: AuthorSpan[];
  edits: CapturedEdit[];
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
    isAuthorshipAuthor(entry?.author) &&
    typeof entry.timestamp === "number" &&
    typeof entry.range?.from === "number" &&
    typeof entry.range.to === "number"
  );
}

function captureEdits(doc: Y.Doc): CapturedEdit[] {
  const copiesOf = createCopyFinder(doc);
  const locate = createLocator(doc, copiesOf);
  return directEditsOf(doc).map(({ anchors, ...kept }) => {
    const place = locate({ ...kept, anchors });
    if (!place) return { record: kept };
    const record = { ...kept, ...surroundings(place) };
    const copies = copiesOf(record);
    const index = copies.findIndex((c) => c.parent === place.parent && c.from === place.from);
    return index === -1 ? { record: kept } : { record, copy: { index, of: copies.length } };
  });
}

/** Read colours and direct edits off the content that is about to go. `text` is its flat text. */
export function captureAttribution(doc: Y.Doc, text = extractText(doc)): Attribution {
  const edits = captureEdits(doc);
  if (doc.getMap(Y_MAP_AUTHORSHIP).size === 0) return { text, spans: [], edits };
  const starts = textStarts(textBlocks(doc));
  const spans: AuthorSpan[] = [];
  doc.getMap(Y_MAP_AUTHORSHIP).forEach((raw, id) => {
    if (!isAuthorship(raw)) return;
    const { author, timestamp, range, relRange } = raw;
    const from = relRange ? flatOf(doc, starts, relRange.fromRel) : range.from;
    const to = relRange ? flatOf(doc, starts, relRange.toRel) : range.to;
    if (from !== null && to !== null && from < to) spans.push({ id, author, timestamp, from, to });
  });
  return { text, spans, edits };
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

/** A letter or digit of a script that puts spaces between its words. */
const IN_WORD =
  /(?!\p{sc=Han}|\p{sc=Hiragana}|\p{sc=Katakana}|\p{sc=Thai}|\p{sc=Lao}|\p{sc=Khmer}|\p{sc=Myanmar})[\p{L}\p{N}\p{M}]/u;

/**
 * The changes, each grown over the rest of a word it changed only part of: the
 * shared "s" of "kiwis" and "plums" is not a letter the AI wrote.
 */
export function wholeWordHunks(hunks: readonly Hunk[], oldText: string, newText: string): Hunk[] {
  const cuts = (text: string, at: number) =>
    at > 0 && at < text.length && IN_WORD.test(text[at - 1]) && IN_WORD.test(text[at]);
  return hunks.map((hunk, i) => {
    const { oldFrom, oldTo, newFrom, newTo } = hunk;
    const start = i > 0 ? hunks[i - 1].oldTo : 0;
    const end = hunks[i + 1]?.oldFrom ?? oldText.length;
    let before = 0;
    let after = 0;
    if (cuts(oldText, oldFrom) || cuts(newText, newFrom)) {
      while (oldFrom - before > start && IN_WORD.test(oldText[oldFrom - before - 1])) before++;
    }
    if (cuts(oldText, oldTo) || cuts(newText, newTo)) {
      while (oldTo + after < end && IN_WORD.test(oldText[oldTo + after])) after++;
    }
    return {
      ...hunk,
      oldFrom: oldFrom - before,
      oldTo: oldTo + after,
      newFrom: newFrom - before,
      newTo: newTo + after,
    };
  });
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
 * they left. One that this change of content took the text from is dropped; one
 * the user had already typed over stays listed, for its earlier text. Call it
 * inside a transaction with a server origin.
 */
export function writeAttribution(
  doc: Y.Doc,
  spans: readonly AuthorSpan[],
  edits: readonly CapturedEdit[],
): void {
  const colours = doc.getMap(Y_MAP_AUTHORSHIP);
  for (const key of [...colours.keys()]) colours.delete(key);
  const blocks = textBlocks(doc);
  const taken = new Set(spans.map((span) => span.id));
  const pieces = new Map<string, number>();
  for (const span of spans) {
    for (const entry of entriesFor(span, blocks)) {
      // The pieces of one entry keep its id with `#n` after it, as the editor's splits do.
      const n = pieces.get(entry.id) ?? 0;
      pieces.set(entry.id, n + 1);
      const id = n === 0 ? entry.id : pieceId((key) => taken.has(key), entry.id, n);
      taken.add(id);
      colours.set(id, { ...entry, id });
    }
  }

  const map = doc.getMap(Y_MAP_DIRECT_EDITS);
  for (const key of [...map.keys()]) map.delete(key);
  const copiesOf = createCopyFinder(doc);
  for (const { record, copy } of edits) {
    if (!copy) {
      map.set(record.id, record);
      continue;
    }
    const copies = copiesOf(record);
    if (copies.length !== copy.of) continue;
    const place = copies[copy.index];
    const { twin: _was, ...edit } = record;
    map.set(record.id, {
      ...edit,
      ...(copy.of > 1 ? { twin: true } : {}),
      anchors: anchorsFor(place),
    });
  }
}

/** Put what was captured on the content that replaced it. */
export function applyAttribution(
  doc: Y.Doc,
  { text, spans, edits }: Attribution,
  known: readonly Hunk[] | null = null,
): void {
  if (spans.length === 0 && edits.length === 0) return;
  const now = spans.length > 0 ? extractText(doc) : "";
  const hunks = spans.length > 0 ? wholeWordHunks(known ?? lineHunks(text, now), text, now) : [];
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
  const remap = captureRemapInput(doc, filePath);
  const attribution = guarded("read who wrote what", () => captureAttribution(doc, remap.oldText));
  return { remap, attribution };
}

/** Anchor it again in the content that replaced it. */
export function applyAfterSwap(doc: Y.Doc, { remap, attribution }: SwapInput): ReloadRemap {
  const result = applyRemap(doc, remap);
  if (attribution) {
    guarded("write who wrote what", () => applyAttribution(doc, attribution, result.hunks));
  }
  return result;
}
