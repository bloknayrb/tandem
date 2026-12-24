/**
 * Finding a direct edit in the live document.
 *
 * **A live anchor does not prove the AI's content is still there.** Joining two
 * paragraphs, swapping two list items or typing inside a paragraph all leave a
 * Yjs id alive with the user's text under it, so putting back on the strength
 * of an anchor would delete that text. An edit therefore has a place only when
 * the content now at it equals what the AI left (`record.after`). The anchors
 * say where to look first; when they are dead (Enter re-creates the text), the
 * content with its recorded surroundings must occur exactly once, and must have
 * done so all along: with a second copy about (`record.twin`), deleting the
 * AI's would leave the user's own as the only match.
 *
 * An edit that left nothing behind (a deletion) is a gap. It has a place only
 * while its neighbours still touch, so text typed there, or a file reverted
 * to before the deletion, never receives a second copy.
 */

import * as Y from "yjs";
import { childrenOf, getElementTextLength, isTextblockName } from "../positions/ydoc.js";
import {
  type DirectEditRecord,
  type EditAnchors,
  type NodeJson,
  plainText,
  signature,
} from "./record.js";

/** A place in the document: a range of `parent`'s children, or of its characters. */
export interface Place {
  kind: "inline" | "blocks";
  parent: Y.XmlFragment;
  /** Child indices from the root to `parent`; empty for the document body. */
  path: number[];
  from: number;
  to: number;
}

/** How many characters of a text block's surroundings an inline edit remembers. */
const CONTEXT = 16;
/** Text this long identifies itself with one side of its surroundings. */
const SELF_IDENTIFYING = 12;
/** Stands for the start or end of a block, so "at the edge" is part of the surroundings. */
const EDGE = "\u0002";
/** Stands for a line break in a text block's text. */
const BREAK = "\n";

/** A Yjs format value as mark attributes. Overlapping marks carry a `--hash` suffix (y-tiptap). */
function marksOf(attributes: Record<string, unknown> | undefined): NodeJson["marks"] {
  const marks = Object.entries(attributes ?? {})
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([name, value]) => {
      const type = name.replace(/--[a-zA-Z0-9+/=]{8}$/, "");
      const attrs = typeof value === "object" ? (value as Record<string, unknown>) : undefined;
      return attrs && Object.keys(attrs).length > 0 ? { type, attrs } : { type };
    });
  return marks.length > 0 ? marks : undefined;
}

interface Run {
  length: number;
  json: (from: number, to: number) => NodeJson;
}

/** A text block's inline content as runs, one unit per character and per line break. */
function runsOf(block: Y.XmlFragment): Run[] | null {
  const runs: Run[] = [];
  for (const child of childrenOf(block)) {
    if (child instanceof Y.XmlText) {
      for (const op of child.toDelta() as {
        insert: unknown;
        attributes?: Record<string, unknown>;
      }[]) {
        const text = op.insert;
        if (typeof text !== "string") return null;
        const marks = marksOf(op.attributes);
        runs.push({
          length: text.length,
          json: (from, to) => ({
            type: "text",
            text: text.slice(from, to),
            ...(marks ? { marks } : {}),
          }),
        });
      }
    } else {
      if (child.nodeName !== "hardBreak") return null;
      runs.push({ length: 1, json: () => ({ type: "hardBreak" }) });
    }
  }
  return runs;
}

/** A text block's inline content between two offsets, or null when it holds something unknown. */
export function inlineJson(block: Y.XmlFragment, from: number, to: number): NodeJson[] | null {
  const runs = runsOf(block);
  if (!runs) return null;
  const out: NodeJson[] = [];
  let at = 0;
  for (const run of runs) {
    const lo = Math.max(from - at, 0);
    const hi = Math.min(to - at, run.length);
    if (lo < hi) out.push(run.json(lo, hi));
    at += run.length;
  }
  return out;
}

export function elementJson(element: Y.XmlElement, content: NodeJson[]): NodeJson {
  const attrs = Object.fromEntries(
    Object.entries(element.getAttributes() as Record<string, unknown>).filter(
      ([, value]) => value !== null && value !== undefined,
    ),
  );
  return {
    type: element.nodeName,
    ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
    ...(content.length > 0 ? { content } : {}),
  };
}

/** A whole node, or null when it holds something this module cannot write down. */
export function nodeJson(node: Y.XmlElement | Y.XmlText): NodeJson | null {
  if (!(node instanceof Y.XmlElement)) return null;
  const content = isTextblockName(node.nodeName)
    ? inlineJson(node, 0, Number.POSITIVE_INFINITY)
    : blocksJson(node, 0, Number.POSITIVE_INFINITY);
  return content && elementJson(node, content);
}

export function blocksJson(parent: Y.XmlFragment, from: number, to: number): NodeJson[] | null {
  const out: NodeJson[] = [];
  for (const child of childrenOf(parent).slice(from, to)) {
    const json = nodeJson(child);
    if (!json) return null;
    out.push(json);
  }
  return out;
}

export function placeJson(place: Place): NodeJson[] | null {
  return place.kind === "inline"
    ? inlineJson(place.parent, place.from, place.to)
    : blocksJson(place.parent, place.from, place.to);
}

function blockText(block: Y.XmlFragment): string {
  let text = "";
  for (const child of childrenOf(block)) {
    text +=
      child instanceof Y.XmlText
        ? (child.toDelta() as { insert: unknown }[])
            .map((op) => (typeof op.insert === "string" ? op.insert : BREAK))
            .join("")
        : BREAK;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Surroundings and anchors
// ---------------------------------------------------------------------------

/** `text` without the half of a character a cut can leave at either end: Yjs can't store one. */
const wholeCharacters = (text: string): string =>
  text.replace(/^[\uDC00-\uDFFF]/, "").replace(/[\uD800-\uDBFF]$/, "");

/** A neighbour block's signature, or the edge of its parent. Long ones are cut: this only tells copies apart. */
const neighbour = (signature: string | undefined): string =>
  signature === undefined ? EDGE : wholeCharacters(signature.slice(0, 200));

function blockSignature(node: Y.XmlElement | Y.XmlText): string {
  const json = nodeJson(node);
  return json ? signature([json]) : "?";
}

/** The characters on both sides of a range of a block's text. */
function textAround(text: string, from: number, to: number) {
  const prev = from < CONTEXT ? EDGE + text.slice(0, from) : text.slice(from - CONTEXT, from);
  const next = to + CONTEXT > text.length ? text.slice(to) + EDGE : text.slice(to, to + CONTEXT);
  return { prev: wholeCharacters(prev), next: wholeCharacters(next) };
}

/** What stands directly before and after a place. */
export function surroundings(place: Place): { prev: string; next: string } {
  if (place.kind === "inline") return textAround(blockText(place.parent), place.from, place.to);
  const children = childrenOf(place.parent);
  const at = (index: number) =>
    neighbour(children[index] ? blockSignature(children[index]) : undefined);
  return { prev: at(place.from - 1), next: at(place.to) };
}

/** The Y.XmlText and index holding an offset, taking the run on the given side at a boundary. */
function textPoint(
  block: Y.XmlFragment,
  offset: number,
  side: "left" | "right",
): { type: Y.XmlText; index: number } | null {
  let at = 0;
  let found: { type: Y.XmlText; index: number } | null = null;
  for (const child of childrenOf(block)) {
    const length = child instanceof Y.XmlText ? child.length : 1;
    if (child instanceof Y.XmlText && offset >= at && offset <= at + length) {
      found = { type: child, index: offset - at };
      if (side === "left") return found;
    }
    at += length;
  }
  return found;
}

/** Anchors on the first and last thing in the place, or on its neighbours when it is a gap. */
export function anchorsFor(place: Place): EditAnchors {
  const rel = (type: Y.XmlFragment | Y.XmlText, index: number, assoc: number) =>
    Y.relativePositionToJSON(
      Y.createRelativePositionFromTypeIndex(type as Y.AbstractType<unknown>, index, assoc),
    );
  const gap = place.from === place.to;
  if (place.kind === "blocks") {
    return {
      from: rel(place.parent, place.from, gap ? -1 : 0),
      to: rel(place.parent, place.to, gap ? 0 : -1),
    };
  }
  const from = textPoint(place.parent, place.from, gap ? "left" : "right");
  const to = textPoint(place.parent, place.to, gap ? "right" : "left");
  // A block left with no text at all is known by itself.
  if (!from || !to) return { from: rel(place.parent, 0, 0), to: rel(place.parent, 0, 0) };
  return {
    from: rel(from.type, from.index, gap ? -1 : 0),
    to: rel(to.type, to.index, gap ? 0 : -1),
  };
}

/** The path from the root to a node, or null when it is no longer in the document. */
function pathTo(root: Y.XmlFragment, node: unknown): number[] | null {
  const path: number[] = [];
  let current = node;
  while (current !== root) {
    if (!(current instanceof Y.XmlElement || current instanceof Y.XmlText)) return null;
    const parent = current.parent;
    if (!(parent instanceof Y.XmlFragment)) return null;
    const index = childrenOf(parent).indexOf(current);
    if (index === -1) return null;
    path.unshift(index);
    current = parent;
  }
  return path;
}

function resolve(doc: Y.Doc, anchor: unknown): { type: unknown; index: number } | null {
  try {
    return Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(anchor),
      doc,
    );
  } catch {
    return null; // Malformed, or from a document this one never saw.
  }
}

/** Whether the very thing an anchor was put on is still in the document, whatever it reads now. */
function isAlive(doc: Y.Doc, anchor: unknown): boolean {
  try {
    const id = Y.createRelativePositionFromJSON(anchor).item;
    return id !== null && Y.getItem(doc.store, id).deleted === false;
  } catch {
    return false; // Malformed, or from a document this one never saw.
  }
}

/** An inline anchor as its block and an offset in it. */
function inlineEnd(point: { type: unknown; index: number } | null) {
  if (point?.type instanceof Y.XmlElement && isTextblockName(point.type.nodeName)) {
    return { block: point.type, offset: 0 };
  }
  if (!point || !(point.type instanceof Y.XmlText)) return null;
  const block = point.type.parent;
  if (!(block instanceof Y.XmlElement) || !isTextblockName(block.nodeName)) return null;
  let offset = point.index;
  for (const child of childrenOf(block)) {
    if (child === point.type) return { block, offset };
    offset += child instanceof Y.XmlText ? child.length : 1;
  }
  return null;
}

/** Where the record's anchors point now. Nothing about the content is checked here. */
function anchoredPlace(doc: Y.Doc, root: Y.XmlFragment, record: DirectEditRecord): Place | null {
  if (!record.anchors) return null;
  const from = resolve(doc, record.anchors.from);
  const to = resolve(doc, record.anchors.to);
  if (record.kind === "inline") {
    const start = inlineEnd(from);
    const end = inlineEnd(to);
    if (!start || !end || start.block !== end.block || start.offset > end.offset) return null;
    const path = pathTo(root, start.block);
    return (
      path && { kind: "inline", parent: start.block, path, from: start.offset, to: end.offset }
    );
  }
  if (!from || !to || from.type !== to.type || from.index > to.index) return null;
  if (!(from.type instanceof Y.XmlFragment)) return null;
  const path = pathTo(root, from.type);
  return path && { kind: "blocks", parent: from.type, path, from: from.index, to: to.index };
}

/** Whether the content a deletion took out stands right beside the gap already. */
function alreadyBack(place: Place, before: readonly NodeJson[]): boolean {
  const wanted = signature(before);
  const size = place.kind === "blocks" ? before.length : plainText(before).length;
  const beside = [
    { ...place, from: Math.max(0, place.from - size) },
    { ...place, to: place.to + size },
  ];
  return beside.some((p) => signature(placeJson(p) ?? []) === wanted);
}

/** How many sides of the place still read as they did right after the edit. */
function matchingSides(place: Place, record: DirectEditRecord) {
  const { prev, next } = surroundings(place);
  return { prev: prev === record.prev, next: next === record.next };
}

/**
 * Whether an edit inside a block now stands in one alone. Undoing an Enter does
 * that: Yjs restores the whole paragraph as it was and leaves the AI's words
 * behind in the half it removes, so putting back would repeat the original.
 */
function isStranded(place: Place, record: DirectEditRecord): boolean {
  if (place.kind !== "inline" || (record.prev === EDGE && record.next === EDGE)) return false;
  return place.from === 0 && place.to === getElementTextLength(place.parent as Y.XmlElement);
}

/**
 * Whether the place still holds exactly what the AI left. `beside` says that a
 * neighbour of a gap is known to be the original one, though it may read
 * differently now.
 */
function holds(place: Place, record: DirectEditRecord, beside: boolean): boolean {
  const json = placeJson(place);
  if (!json || signature(json) !== signature(record.after)) return false;
  if (isStranded(place, record)) return false;
  if (record.after.length > 0) return true;
  // A gap holds nothing to compare, and a dead anchor also resolves to a point:
  // its surroundings have to say it is the right one.
  const { prev, next } = matchingSides(place, record);
  if (prev && next) return true;
  const known = beside || (prev && record.prev !== EDGE) || (next && record.next !== EDGE);
  return known && !alreadyBack(place, record.before ?? []);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

interface Searched<T> {
  parent: Y.XmlFragment;
  path: number[];
  content: T;
}

/** What a search reads, once: every block's text, and every other parent's children as signatures. */
function documentIndex(root: Y.XmlFragment) {
  const walk = (visit: (parent: Y.XmlFragment, path: number[], isText: boolean) => void) => {
    const step = (parent: Y.XmlFragment, path: number[]) => {
      const isText = parent instanceof Y.XmlElement && isTextblockName(parent.nodeName);
      visit(parent, path, isText);
      if (isText) return;
      childrenOf(parent).forEach((child, i) => {
        if (child instanceof Y.XmlElement) step(child, [...path, i]);
      });
    };
    step(root, []);
  };
  let texts: Searched<string>[] | undefined;
  let parents: Searched<string[]>[] | undefined;
  return {
    texts() {
      if (texts) return texts;
      const found: Searched<string>[] = [];
      walk((parent, path, isText) => {
        if (isText) found.push({ parent, path, content: blockText(parent) });
      });
      texts = found;
      return found;
    },
    parents() {
      if (parents) return parents;
      const found: Searched<string[]>[] = [];
      walk((parent, path, isText) => {
        if (!isText) found.push({ parent, path, content: childrenOf(parent).map(blockSignature) });
      });
      parents = found;
      return found;
    },
  };
}

const identifiesItself = (record: DirectEditRecord): boolean =>
  plainText(record.after).length >= SELF_IDENTIFYING;

/** Whether these are the record's surroundings: both sides, or a real one for content that is long enough. */
function agrees(record: DirectEditRecord, { prev, next }: { prev: string; next: string }): boolean {
  const [before, after] = [prev === record.prev, next === record.next];
  if (before && after) return true;
  // The edge of a block or list is no evidence by itself: everything has one.
  const real = (before && prev !== EDGE) || (after && next !== EDGE);
  return real && identifiesItself(record);
}

function textCopies(index: Searched<string>[], record: DirectEditRecord): Place[] {
  const needle = plainText(record.after);
  const wanted = signature(record.after);
  // A deletion left nothing to look for but the place where its two sides meet.
  const [lead, tail] = [record.prev.replace(EDGE, ""), record.next.replace(EDGE, "")];
  const pattern = needle === "" ? lead + tail : needle;
  const shift = needle === "" ? lead.length : 0;
  const found: Place[] = [];
  for (const { parent, path, content: text } of index) {
    for (let hit = text.indexOf(pattern); hit !== -1; hit = text.indexOf(pattern, hit + 1)) {
      const from = hit + shift;
      const place: Place = { kind: "inline", parent, path, from, to: from + needle.length };
      if (
        agrees(record, textAround(text, place.from, place.to)) &&
        !isStranded(place, record) &&
        signature(placeJson(place) ?? []) === wanted
      ) {
        found.push(place);
      }
      if (hit >= text.length) break; // `indexOf("")` answers the end for ever.
    }
  }
  return found;
}

function blockCopies(index: Searched<string[]>[], record: DirectEditRecord): Place[] {
  const wanted = record.after.map((node) => signature([node]));
  const found: Place[] = [];
  for (const { parent, path, content: all } of index) {
    for (let from = 0; from + wanted.length <= all.length; from++) {
      const to = from + wanted.length;
      if (!wanted.every((one, i) => all[from + i] === one)) continue;
      if (!agrees(record, { prev: neighbour(all[from - 1]), next: neighbour(all[to]) })) continue;
      found.push({ kind: "blocks", parent, path, from, to });
    }
  }
  return found;
}

/**
 * Every place that reads like the edit, its surroundings included, in document
 * order. The document is read at most once: use a new one after any change.
 */
export function createCopyFinder(doc: Y.Doc): (record: DirectEditRecord) => Place[] {
  const index = documentIndex(doc.getXmlFragment("default"));
  return (record) =>
    record.kind === "inline"
      ? textCopies(index.texts(), record)
      : blockCopies(index.parents(), record);
}

/** Whether the only copy can be trusted to be the edit: something about it has to be its own. */
const isTelling = (record: DirectEditRecord): boolean =>
  !record.twin && (record.prev !== EDGE || record.next !== EDGE || identifiesItself(record));

/**
 * Finds edits in the document as it is now: the place of one, or null when its
 * text changed, went, or cannot be told from a copy. Use one locator for
 * several edits, and a new one after any change.
 */
export function createLocator(
  doc: Y.Doc,
  copiesOf = createCopyFinder(doc),
): (record: DirectEditRecord) => Place | null {
  const root = doc.getXmlFragment("default");
  return (record) => {
    if (record.before === null) return null;
    const anchored = anchoredPlace(doc, root, record);
    const beside = isAlive(doc, record.anchors?.from) || isAlive(doc, record.anchors?.to);
    if (anchored && holds(anchored, record, beside)) return anchored;
    if (!isTelling(record)) return null;
    const found = copiesOf(record);
    return found.length === 1 ? found[0] : null;
  };
}

export const locate = (doc: Y.Doc, record: DirectEditRecord): Place | null =>
  createLocator(doc)(record);

/**
 * Roughly where an edit was, for scrolling to one that has no place any more.
 * Never put anything back here: the text now at it may be the user's.
 */
export const whereabouts = (doc: Y.Doc, record: DirectEditRecord): Place | null =>
  anchoredPlace(doc, doc.getXmlFragment("default"), record);

/** Whether a place lies inside one of another place's blocks. */
export function contains(outer: Place, inner: Place): boolean {
  if (outer.kind !== "blocks" || inner.path.length <= outer.path.length) return false;
  const index = inner.path[outer.path.length];
  return (
    outer.path.every((step, i) => inner.path[i] === step) && outer.from <= index && index < outer.to
  );
}
