/**
 * Indexed Y.Xml walks are quadratic (#2624, following #2610 / #2620).
 *
 * `Y.XmlFragment` and `Y.XmlElement` keep no search marker, so `x.get(i)` walks
 * the child list from `_start` on every call and `for (i < x.length) x.get(i)`
 * is Θ(children²). #2624 converted the remaining loops on the hot paths:
 * position resolution (`resolveToElement`, `rangeOverlapsHeadingPrefix`,
 * `findXmlTextAtOffset`, `relPosToFlatOffset`, and the single `get` that
 * followed each resolution), the whole-document authorship stamp, the
 * Save-As plaintext flatten, and the outline/section tools.
 *
 * Three layers here:
 *
 *   1. An ORACLE against verbatim copies of the old index-loop code, over
 *      fixtures holding a top-level Y.XmlText, a trailing non-element child,
 *      headings at both boundaries, hard breaks and nested lists. The new walks
 *      must report the same raw child indices, offsets, anchors and output.
 *   2. SCALE: per site, a multi-thousand-block document (and one large
 *      top-level list) with `get`/`insert`/`delete` spies filtered to the body
 *      or the list, plus a wall-clock bound on the whole call.
 *   3. A SOURCE SCAN for the idiom itself in `src/server` and `src/shared`, so
 *      a new `for (i < x.length) x.get(i)` fails here rather than on a user's
 *      100k-block document. Each surviving site is allowlisted with its bound.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  FRONTMATTER_ATTR,
  MARKDOWN_HTML_ATTR,
  MARKDOWN_RAW_ATTR,
} from "../../src/server/file-io/mdast-ydoc.js";
import { flattenPlaintextBreaks } from "../../src/server/file-io/plaintext-flatten.js";
import { stampClaudeAuthorshipWholeDoc } from "../../src/server/mcp/authorship-stamp.js";
import { getOutline, getSection } from "../../src/server/mcp/document.js";
import {
  collectXmlTexts,
  extractText,
  getElementText,
  isHardBreakElement,
  TEXTBLOCK_NODES,
} from "../../src/server/mcp/document-model.js";
import {
  anchoredRange,
  refreshAllRanges,
  refreshRange,
  validateRange,
} from "../../src/server/positions.js";
import { flatStartIndexGetter, relPosToFlatOffset } from "../../src/server/rel-pos-flat.js";
import { Y_MAP_AUTHORSHIP } from "../../src/shared/constants.js";
import { flattenHeadingText, headingPrefix } from "../../src/shared/offsets.js";
import { withInternal } from "../../src/shared/origins.js";
import type {
  ElementPosition,
  FlatOffset,
  SerializedRelPos,
} from "../../src/shared/positions/types.js";
import { toFlatOffset, toSerializedRelPos } from "../../src/shared/positions/types.js";
import {
  flatOffsetToRelPos,
  getElementTextLength,
  getHeadingPrefixLength,
  rangeOverlapsHeadingPrefix,
  resolveToElement,
} from "../../src/shared/positions/ydoc.js";
import type { AuthorshipRange } from "../../src/shared/types.js";
import { insertPerRun } from "../helpers/per-run-writer.js";
import { expectWithinMs } from "../helpers/timing.js";
import { makeAnnotation, makeMarkdownDoc } from "../helpers/ydoc-factory.js";

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The old code, verbatim apart from names and the `old` prefix. Do not "fix"
// these: they are what the new walks must agree with.
// ---------------------------------------------------------------------------

function oldFindXmlTextAtOffset(
  element: Y.XmlElement,
  textOffset: number,
): { xmlText: Y.XmlText; offsetInXmlText: number } | null {
  let accumulated = 0;
  let hasPriorContent = false;
  for (let i = 0; i < element.length; i++) {
    const child = element.get(i);
    if (child instanceof Y.XmlText) {
      const len = child.length;
      if (accumulated + len > textOffset) {
        return { xmlText: child, offsetInXmlText: textOffset - accumulated };
      }
      accumulated += len;
      hasPriorContent = true;
    } else if (child instanceof Y.XmlElement) {
      if (isHardBreakElement(child)) {
        if (textOffset === accumulated) return null;
        accumulated += 1;
        hasPriorContent = true;
      } else {
        if (hasPriorContent) {
          if (textOffset === accumulated) {
            return null;
          }
          accumulated += 1;
        }
        const childTextLen = getElementTextLength(child);
        if (accumulated + childTextLen > textOffset) {
          return oldFindXmlTextAtOffset(child, textOffset - accumulated);
        }
        accumulated += childTextLen;
        hasPriorContent = true;
      }
    }
  }
  if (textOffset === accumulated) {
    for (let i = element.length - 1; i >= 0; i--) {
      const child = element.get(i);
      if (child instanceof Y.XmlText) {
        return { xmlText: child, offsetInXmlText: child.length };
      } else if (child instanceof Y.XmlElement) {
        return oldFindXmlTextAtOffset(child, getElementTextLength(child));
      }
    }
  }
  return null;
}

function oldResolveToElement(
  fragment: Y.XmlFragment,
  charOffset: FlatOffset,
): ElementPosition | null {
  let accumulated = 0;

  for (let i = 0; i < fragment.length; i++) {
    const node = fragment.get(i);
    if (!(node instanceof Y.XmlElement)) continue;

    const prefixLen = getHeadingPrefixLength(node);
    const textLen = getElementTextLength(node);
    const fullLen = prefixLen + textLen;

    if (accumulated + fullLen > charOffset) {
      const offsetInFull = charOffset - accumulated;
      const clampedFromPrefix = offsetInFull < prefixLen && prefixLen > 0;
      const textOffset = Math.max(0, offsetInFull - prefixLen);
      return { elementIndex: i, textOffset, clampedFromPrefix };
    }

    accumulated += fullLen;

    if (i < fragment.length - 1) {
      accumulated += 1;
      if (accumulated > charOffset) {
        return { elementIndex: i, textOffset: textLen, clampedFromPrefix: false };
      }
    }
  }

  if (fragment.length > 0) {
    const lastNode = fragment.get(fragment.length - 1);
    if (lastNode instanceof Y.XmlElement) {
      return {
        elementIndex: fragment.length - 1,
        textOffset: getElementTextLength(lastNode),
        clampedFromPrefix: false,
      };
    }
  }

  return null;
}

function oldRangeOverlapsHeadingPrefix(
  fragment: Y.XmlFragment,
  from: FlatOffset,
  to: FlatOffset,
): boolean {
  let accumulated = 0;

  for (let i = 0; i < fragment.length; i++) {
    const node = fragment.get(i);
    if (!(node instanceof Y.XmlElement)) continue;

    const prefixLen = getHeadingPrefixLength(node);
    if (prefixLen > 0 && accumulated < to && accumulated + prefixLen > from) return true;

    accumulated += prefixLen + getElementTextLength(node);

    if (i < fragment.length - 1) accumulated += 1;
  }

  return false;
}

function oldFlatOffsetToRelPos(
  doc: Y.Doc,
  offset: FlatOffset,
  assoc: 0 | -1,
): SerializedRelPos | null {
  const fragment = doc.getXmlFragment("default");
  const resolved = oldResolveToElement(fragment, offset);
  if (!resolved || resolved.clampedFromPrefix) return null;

  const node = fragment.get(resolved.elementIndex);
  if (!(node instanceof Y.XmlElement)) return null;

  let found = oldFindXmlTextAtOffset(node, resolved.textOffset);
  if (!found && resolved.textOffset > 0) {
    const before = oldFindXmlTextAtOffset(node, resolved.textOffset - 1);
    if (before) found = { xmlText: before.xmlText, offsetInXmlText: before.xmlText.length };
  }
  if (!found) return null;
  const rpos = Y.createRelativePositionFromTypeIndex(found.xmlText, found.offsetInXmlText, assoc);
  return toSerializedRelPos(Y.relativePositionToJSON(rpos));
}

function oldRelPosToFlatOffset(doc: Y.Doc, relPosJson: SerializedRelPos): FlatOffset | null {
  let absPos;
  try {
    const rpos = Y.createRelativePositionFromJSON(relPosJson);
    absPos = Y.createAbsolutePositionFromRelativePosition(rpos, doc);
  } catch {
    return null;
  }
  if (!absPos) return null;

  const fragment = doc.getXmlFragment("default");
  let accumulated = 0;

  for (let i = 0; i < fragment.length; i++) {
    const node = fragment.get(i);
    if (!(node instanceof Y.XmlElement)) continue;

    const prefixLen = getHeadingPrefixLength(node);

    const xmlTexts = collectXmlTexts(node);
    for (const { xmlText, offsetFromStart } of xmlTexts) {
      if (xmlText === absPos.type) {
        return toFlatOffset(accumulated + prefixLen + offsetFromStart + absPos.index);
      }
    }

    accumulated += prefixLen + getElementTextLength(node);
    if (i < fragment.length - 1) {
      accumulated += 1;
    }
  }
  return null;
}

function oldGetOutline(fragment: Y.XmlFragment) {
  const outline: Array<{ level: number; text: string; index: number }> = [];
  for (let i = 0; i < fragment.length; i++) {
    const node = fragment.get(i);
    if (node instanceof Y.XmlElement && node.nodeName === "heading") {
      const level = Number(node.getAttribute("level") ?? 1);
      outline.push({ level, text: flattenHeadingText(getElementText(node)), index: i });
    }
  }
  return outline;
}

function oldGetSection(fragment: Y.XmlFragment, sectionName: string) {
  const lines: string[] = [];
  let inSection = false;
  let sectionLevel = 0;

  for (let i = 0; i < fragment.length; i++) {
    const node = fragment.get(i);
    if (!(node instanceof Y.XmlElement)) continue;
    const raw = getElementText(node);
    const text = node.nodeName === "heading" ? flattenHeadingText(raw) : raw;

    if (node.nodeName === "heading") {
      const level = Number(node.getAttribute("level") ?? 1);
      if (inSection && level <= sectionLevel) break;
      if (!inSection && text.trim().toLowerCase() === sectionName.trim().toLowerCase()) {
        inSection = true;
        sectionLevel = level;
        lines.push(headingPrefix(level) + text);
        continue;
      }
    }

    if (inSection) {
      if (node.nodeName === "heading") {
        const level = Number(node.getAttribute("level") ?? 1);
        lines.push(headingPrefix(level) + text);
      } else {
        lines.push(text);
      }
    }
  }

  if (!inSection) return { found: false };
  return { found: true, text: lines.join("\n") };
}

/**
 * The old stamp loop: `anchoredRange` per block, which is `validateRange`
 * against the hoisted text then `flatOffsetToRelPos(from, 0)` and
 * `flatOffsetToRelPos(to, -1)` — here through the old resolver.
 */
function oldStampEntries(doc: Y.Doc, startIndex = 0) {
  const fragment = doc.getXmlFragment("default");
  const flatText = extractText(doc);
  const out = new Map<string, { range: { from: number; to: number }; relRange: unknown }>();
  let flatCursor = 0;
  for (let i = 0; i < fragment.length; i++) {
    const node = fragment.get(i);
    if (!(node instanceof Y.XmlElement)) continue;
    const prefixLen = getHeadingPrefixLength(node);
    const textLen = getElementTextLength(node);
    const from = flatCursor + prefixLen;
    const to = from + textLen;
    flatCursor = to + 1;
    if (i < startIndex) continue;
    if (from >= to) continue;
    const v = validateRange(doc, toFlatOffset(from), toFlatOffset(to), { text: flatText });
    if (!v.ok) continue;
    const fromRel = oldFlatOffsetToRelPos(doc, toFlatOffset(from), 0);
    const toRel = oldFlatOffsetToRelPos(doc, toFlatOffset(to), -1);
    out.set(`claude-block-${i}`, {
      range: { from, to },
      relRange: fromRel && toRel ? { fromRel, toRel } : undefined,
    });
  }
  return out;
}

/** The old flatten, with its index-walking collect and replace-by-index mutation. */
type Segment = { insert: string | object; attributes?: Record<string, unknown> };
const OLD_DROPPED = new Set([MARKDOWN_RAW_ATTR, MARKDOWN_HTML_ATTR, FRONTMATTER_ATTR]);
const OLD_LINE_BREAK = /\r\n|[\r\n]/;

function oldTextblockLines(node: Y.XmlElement): Segment[][] | null {
  if (!TEXTBLOCK_NODES.has(node.nodeName)) return null;
  const lines: Segment[][] = [[]];
  let sawBreak = false;
  const startLine = () => {
    sawBreak = true;
    lines.push([]);
  };
  for (let i = 0; i < node.length; i += 1) {
    const child = node.get(i);
    if (isHardBreakElement(child)) {
      startLine();
      continue;
    }
    if (!(child instanceof Y.XmlText)) return null;
    for (const op of child.toDelta() as Segment[]) {
      if (typeof op.insert !== "string") {
        if (op.insert instanceof Y.XmlElement && isHardBreakElement(op.insert)) startLine();
        else lines[lines.length - 1].push(op);
        continue;
      }
      const pieces = op.insert.split(OLD_LINE_BREAK);
      for (const [p, piece] of pieces.entries()) {
        if (p > 0) startLine();
        if (piece.length > 0) {
          lines[lines.length - 1].push({ insert: piece, attributes: op.attributes });
        }
      }
    }
  }
  return sawBreak ? lines : null;
}

function oldFlattenPlaintextBreaks(doc: Y.Doc): boolean {
  const fragment = doc.getXmlFragment("default");
  const work: Array<{
    index: number;
    name: string;
    attrs: Record<string, unknown>;
    lines: Segment[][];
  }> = [];
  for (let i = 0; i < fragment.length; i += 1) {
    const node = fragment.get(i);
    if (!(node instanceof Y.XmlElement)) continue;
    const lines = oldTextblockLines(node);
    if (lines) work.push({ index: i, name: node.nodeName, attrs: node.getAttributes(), lines });
  }
  if (work.length === 0) return false;
  for (const { index, name, attrs, lines } of work.reverse()) {
    fragment.delete(index, 1);
    const collapse = name === "heading";
    const blocks = collapse ? 1 : lines.length;
    const created: Y.XmlElement[] = [];
    for (let b = 0; b < blocks; b += 1) {
      const el = new Y.XmlElement(name);
      for (const [key, value] of Object.entries(attrs)) {
        if (OLD_DROPPED.has(key)) continue;
        el.setAttribute(key, value as never);
      }
      created.push(el);
    }
    fragment.insert(index, created);
    for (const [b, el] of created.entries()) {
      const text = new Y.XmlText();
      el.insert(0, [text]);
      if (!collapse) {
        insertPerRun(text, lines[b]);
        continue;
      }
      for (const [i, segments] of lines.entries()) {
        if (i > 0) text.insert(text.length, " ", {});
        insertPerRun(text, segments, text.length);
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type Spec =
  | string
  | { br: true }
  | { name: string; attrs?: Record<string, unknown>; children?: Spec[] };

/** Build attached, top-down, so every Y.XmlText is populated after it is attached. */
function build(parent: Y.XmlFragment, specs: Spec[]): void {
  for (const spec of specs) {
    if (typeof spec === "string") {
      const t = new Y.XmlText();
      parent.insert(parent.length, [t]);
      t.insert(0, spec);
    } else if ("br" in spec) {
      parent.insert(parent.length, [new Y.XmlElement("hardBreak")]);
    } else {
      const el = new Y.XmlElement(spec.name);
      parent.insert(parent.length, [el]);
      for (const [k, v] of Object.entries(spec.attrs ?? {})) el.setAttribute(k, v as never);
      build(el, spec.children ?? []);
    }
  }
}

const p = (...children: Spec[]): Spec => ({ name: "paragraph", children });
const h = (level: number, text: string): Spec => ({
  name: "heading",
  attrs: { level },
  children: [text],
});
const li = (...children: Spec[]): Spec => ({ name: "listItem", children });
const ul = (...children: Spec[]): Spec => ({ name: "bulletList", children });

/** Every shape the old loops had an opinion on. */
const FIXTURES: Record<string, Spec[]> = {
  "top-level text first, trailing text last": [
    "lead",
    h(2, "Top"),
    p("ab", { br: true }, "cd"),
    p(),
    ul(li(p("one")), li(p("two"), ul(li(p("deep"), p("er"))))),
    h(1, "Mid"),
    p({ br: true }, "x", { br: true }, { br: true }),
    h(3, "End"),
    "tail",
  ],
  "headings at both boundaries, no stray text": [
    h(1, "Start"),
    p("body one"),
    { name: "blockquote", children: [p("q1"), p("q2")] },
    h(2, "Start"),
    p("sub"),
    h(1, "Finish"),
  ],
  "trailing non-element after an empty heading": [p("only"), h(2, ""), "x"],
};

function docFrom(specs: Spec[]): Y.Doc {
  const doc = new Y.Doc();
  build(doc.getXmlFragment("default"), specs);
  return doc;
}

/** Highest offset worth probing: past the end, so the clamp arms run too. */
function probeEnd(doc: Y.Doc): number {
  return extractText(doc).length + 2;
}

describe("#2624 oracle: the converted walks agree with the old index loops", () => {
  for (const [label, specs] of Object.entries(FIXTURES)) {
    describe(label, () => {
      it("resolveToElement, at every offset", () => {
        const doc = docFrom(specs);
        const fragment = doc.getXmlFragment("default");
        for (let off = 0; off <= probeEnd(doc); off++) {
          const o = toFlatOffset(off);
          expect(resolveToElement(fragment, o), `offset ${off}`).toEqual(
            oldResolveToElement(fragment, o),
          );
        }
      });

      it("rangeOverlapsHeadingPrefix, over every (from, to) pair", () => {
        const doc = docFrom(specs);
        const fragment = doc.getXmlFragment("default");
        const end = probeEnd(doc);
        for (let from = 0; from <= end; from++) {
          for (let to = from; to <= end; to++) {
            const [f, t] = [toFlatOffset(from), toFlatOffset(to)];
            expect(rangeOverlapsHeadingPrefix(fragment, f, t), `[${from}, ${to})`).toBe(
              oldRangeOverlapsHeadingPrefix(fragment, f, t),
            );
          }
        }
      });

      it("flatOffsetToRelPos mints the same anchors, and relPosToFlatOffset reads them back the same", () => {
        const doc = docFrom(specs);
        for (let off = 0; off <= probeEnd(doc); off++) {
          for (const assoc of [0, -1] as const) {
            const o = toFlatOffset(off);
            const minted = flatOffsetToRelPos(doc, o, assoc);
            expect(minted, `offset ${off} assoc ${assoc}`).toEqual(
              oldFlatOffsetToRelPos(doc, o, assoc),
            );
            if (minted) {
              expect(relPosToFlatOffset(doc, minted)).toBe(oldRelPosToFlatOffset(doc, minted));
            }
          }
        }
      });

      it("relPosToFlatOffset through the batch index answers what the walk answers, for every anchor a document can hold", () => {
        // Both arms log the same error for a position whose type the walk never reaches.
        vi.spyOn(console, "error").mockImplementation(() => {});
        const doc = docFrom(specs);
        const body = doc.getXmlFragment("default");
        const positions: SerializedRelPos[] = [];
        const add = (rpos: Y.RelativePosition) =>
          positions.push(toSerializedRelPos(Y.relativePositionToJSON(rpos)));
        // Every anchor the product mints.
        for (let off = 0; off <= probeEnd(doc); off++) {
          for (const assoc of [0, -1] as const) {
            const minted = flatOffsetToRelPos(doc, toFlatOffset(off), assoc);
            if (minted) positions.push(minted);
          }
        }
        // And the ones it does not: every type in the body at both ends and both
        // sides, which covers a top-level text, an empty text (a type-only
        // position), an element as the type, and the body itself.
        const visit = (type: Y.XmlFragment | Y.XmlText) => {
          for (const index of [0, type.length]) {
            for (const assoc of [0, -1])
              add(Y.createRelativePositionFromTypeIndex(type, index, assoc));
          }
          if (type instanceof Y.XmlText) return;
          for (const child of type.toArray()) visit(child as Y.XmlElement | Y.XmlText);
        };
        visit(body);
        // A text outside the body, and one deleted after its anchor was taken.
        const other = doc.getXmlFragment("other");
        const stray = new Y.XmlText();
        other.insert(0, [stray]);
        stray.insert(0, "elsewhere");
        add(Y.createRelativePositionFromTypeIndex(stray, 3));
        const doomed = new Y.XmlElement("paragraph");
        body.insert(body.length, [doomed]);
        const doomedText = new Y.XmlText();
        doomed.insert(0, [doomedText]);
        doomedText.insert(0, "going");
        add(Y.createRelativePositionFromTypeIndex(doomedText, 2));
        body.delete(body.length - 1, 1);

        const getIndex = flatStartIndexGetter(doc);
        let hits = 0;
        for (const [i, rel] of positions.entries()) {
          const walked = relPosToFlatOffset(doc, rel);
          expect(relPosToFlatOffset(doc, rel, getIndex), `position ${i}`).toBe(walked);
          // The copied pre-#2624 loop is the fixed point for both.
          expect(walked, `position ${i}`).toBe(oldRelPosToFlatOffset(doc, rel));
          if (walked !== null) hits += 1;
        }
        // Not vacuous: live anchors resolved, and some positions did not.
        expect(hits).toBeGreaterThan(10);
        expect(hits).toBeLessThan(positions.length);
      });

      it("an index describes the body it was built from, so a write needs a new one", () => {
        // The rule every caller relies on, stated as a test: a getter is created
        // where a read-only loop starts. Kept across a body write it answers for
        // the old body, and the walk (and a fresh getter) for the new one.
        const doc = docFrom(specs);
        const body = doc.getXmlFragment("default");
        const texts: Y.XmlText[] = [];
        const collect = (node: Y.XmlFragment | Y.XmlElement) => {
          for (const child of node.toArray()) {
            if (child instanceof Y.XmlText) texts.push(child);
            else if (child instanceof Y.XmlElement) collect(child);
          }
        };
        collect(body);
        // The last text the walk can place (a fixture may end on one it cannot).
        const rel = texts
          .map(
            (text) =>
              Y.relativePositionToJSON(
                Y.createRelativePositionFromTypeIndex(text, 0),
              ) as Parameters<typeof relPosToFlatOffset>[1],
          )
          .reverse()
          .find((candidate) => relPosToFlatOffset(doc, candidate) !== null);
        if (!rel) throw new Error("fixture has no text the walk can place");
        const stale = flatStartIndexGetter(doc);
        const before = relPosToFlatOffset(doc, rel, stale);
        expect(before).toBe(relPosToFlatOffset(doc, rel));

        const added = new Y.XmlElement("paragraph");
        body.insert(0, [added]);
        const addedText = new Y.XmlText();
        added.insert(0, [addedText]);
        addedText.insert(0, "pushed down");

        const walked = relPosToFlatOffset(doc, rel);
        expect(walked).not.toBe(before);
        expect(relPosToFlatOffset(doc, rel, stale)).toBe(before);
        expect(relPosToFlatOffset(doc, rel, flatStartIndexGetter(doc))).toBe(walked);
      });

      it("a body that cannot be indexed falls back to the walk, once, for the whole pass", () => {
        // Before the index a bad block failed only the anchors whose walk reached
        // it. A failed build must not fail every record in the pass.
        const doc = docFrom(specs);
        const body = doc.getXmlFragment("default");
        const first = body.toArray().find((n): n is Y.XmlElement => n instanceof Y.XmlElement);
        const text = first && collectXmlTexts(first)[0]?.xmlText;
        if (!text) throw new Error("fixture's first block holds no text");
        const rel = Y.relativePositionToJSON(
          Y.createRelativePositionFromTypeIndex(text, 0),
        ) as Parameters<typeof relPosToFlatOffset>[1];
        const walked = relPosToFlatOffset(doc, rel);

        const real = doc.getXmlFragment.bind(doc);
        let builds = 0;
        const spy = vi.spyOn(doc, "getXmlFragment").mockImplementation((name?: string) => {
          // Only the index build asks first; fail it and let the walks through.
          if (builds++ === 0) throw new Error("block the walk helpers cannot read");
          return real(name);
        });
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const getIndex = flatStartIndexGetter(doc);
          expect(relPosToFlatOffset(doc, rel, getIndex)).toBe(walked);
          expect(relPosToFlatOffset(doc, rel, getIndex)).toBe(walked);
          expect(getIndex()).toBeNull();
          // One failed build, then one fragment read per walk: never a second build.
          expect(logged).toHaveBeenCalledTimes(1);
        } finally {
          spy.mockRestore();
          logged.mockRestore();
        }
      });

      it("getOutline and getSection", () => {
        const doc = docFrom(specs);
        const fragment = doc.getXmlFragment("default");
        const outline = getOutline(fragment);
        expect(outline).toEqual(oldGetOutline(fragment));
        for (const name of [...outline.map((e) => e.text), "no such heading"]) {
          expect(getSection(fragment, name)).toEqual(oldGetSection(fragment, name));
        }
      });

      for (const startIndex of [0, 2]) {
        it(`stampClaudeAuthorshipWholeDoc(startIndex ${startIndex}): same ranges and relRange JSON`, () => {
          // A block opening on a hardBreak refuses its anchor, and both the old
          // and the new stamp log that; the oracle compares the outcome.
          vi.spyOn(console, "error").mockImplementation(() => {});
          const doc = docFrom(specs);
          const expected = oldStampEntries(doc, startIndex);
          stampClaudeAuthorshipWholeDoc(doc, startIndex);
          const actual = new Map<string, { range: unknown; relRange: unknown }>();
          doc.getMap(Y_MAP_AUTHORSHIP).forEach((value, key) => {
            const e = value as AuthorshipRange;
            actual.set(key, { range: e.range, relRange: e.relRange });
          });
          expect(actual).toEqual(expected);
          if (startIndex === 0) expect(expected.size).toBeGreaterThan(0);
        });
      }
    });
  }

  it("flattenPlaintextBreaks: same blocks, attributes and flat text as replace-by-index", () => {
    const specs: Spec[] = [
      "lead",
      p("ab", { br: true }, "cd"),
      { name: "heading", attrs: { level: 2 }, children: ["one", { br: true }, "two"] },
      {
        name: "paragraph",
        attrs: { [MARKDOWN_RAW_ATTR]: "x", textAlign: "center" },
        children: ["r1\nr2"],
      },
      { name: "codeBlock", attrs: { language: "js" }, children: ["a\nb\nc"] },
      p("plain"),
      ul(li(p("in", { br: true }, "list"))),
      p({ br: true }),
      "tail",
    ];
    const run = (flatten: (d: Y.Doc) => boolean) => {
      const doc = docFrom(specs);
      const before = extractText(doc);
      let changed = false;
      withInternal(doc, () => {
        changed = flatten(doc);
      });
      return {
        changed,
        before,
        after: extractText(doc),
        xml: doc.getXmlFragment("default").toString(),
      };
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fresh = run(flattenPlaintextBreaks);
    const old = run(oldFlattenPlaintextBreaks);
    expect(fresh.changed).toBe(true);
    expect(fresh.xml).toBe(old.xml);
    expect(fresh.after).toBe(old.after);
    expect(fresh.after).toBe(fresh.before); // byte-neutral, as before
  });
});

// ---------------------------------------------------------------------------
// Scale
// ---------------------------------------------------------------------------

const N = 5_000;
const rep = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join("");

/** Paragraphs with a hard break, and a heading every tenth block. */
function bigDoc(n = N): Y.Doc {
  return makeMarkdownDoc(rep(n, (i) => (i % 10 === 0 ? `## h${i}\n\n` : `para ${i}  \nnext\n\n`)));
}

/**
 * Count the calls of one prototype method whose receiver is `target`.
 *
 * A hand-rolled wrapper rather than `vi.spyOn`: a spy records every call's
 * context and arguments, and against the old quadratic code that is millions
 * of records, which ran the worker out of heap instead of failing the count.
 * `Y.XmlElement` inherits these from `Y.XmlFragment`, so one patch sees both.
 */
const restorers: Array<() => void> = [];
function spyOn(method: "get" | "insert" | "delete", target: object) {
  const proto = Y.XmlFragment.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const original = proto[method];
  let calls = 0;
  proto[method] = function (this: unknown, ...args: unknown[]) {
    if (this === target) calls += 1;
    return original.apply(this, args);
  };
  restorers.push(() => {
    proto[method] = original;
  });
  return () => calls;
}
afterEach(() => {
  for (const restore of restorers.splice(0).reverse()) restore();
});

function timed<T>(fn: () => T): { value: T; elapsed: number } {
  const start = performance.now();
  const value = fn();
  return { value, elapsed: performance.now() - start };
}

describe("#2624 scale: no indexed walk over the body or a large list", () => {
  it("anchoredRange and refreshRange, once per annotation, never index into the body", () => {
    const doc = bigDoc();
    const body = doc.getXmlFragment("default");
    const text = extractText(doc);
    const bodyGets = spyOn("get", body);
    const { value: refreshed, elapsed } = timed(() => {
      const out = [];
      for (let k = 1; k <= 20; k++) {
        const at = text.indexOf("para", Math.floor((text.length * k) / 21));
        const from = toFlatOffset(at);
        const to = toFlatOffset(at + 4);
        const anchored = anchoredRange(doc, from, to, undefined, { rejectHeadingOverlap: true });
        if (!anchored.ok || !anchored.fullyAnchored) throw new Error(`no anchor at ${at}`);
        const ann = makeAnnotation({
          id: `a${k}`,
          range: anchored.range,
          relRange: anchored.relRange,
        });
        out.push(refreshRange(ann, doc));
      }
      return out;
    });
    expect(bodyGets()).toBe(0);
    expect(refreshed.every((r) => r.kind === "ok")).toBe(true);
    expectWithinMs(
      elapsed,
      3_000,
      "anchoredRange + refreshRange are linear per annotation (#2624)",
    );
  });

  it("refreshAllRanges walks the body once, however many annotations it refreshes", () => {
    // Each live anchor used to walk the body from the top, twice per annotation:
    // 3.2 s for 300 comments on a 5 MB document. The equality tests above stay
    // green if the index is never used, so this counts the walks.
    const doc = bigDoc(2_000);
    const body = doc.getXmlFragment("default");
    const text = extractText(doc);
    const annotate = (count: number) => {
      const map = doc.getMap<unknown>("annotations-under-test");
      const anns = [];
      for (let k = 1; k <= count; k++) {
        const at = text.indexOf("para", Math.floor((text.length * k) / (count + 1)));
        const anchored = anchoredRange(doc, toFlatOffset(at), toFlatOffset(at + 4));
        if (!anchored.ok || !anchored.fullyAnchored) throw new Error(`no anchor at ${at}`);
        anns.push(
          makeAnnotation({ id: `a${k}`, range: anchored.range, relRange: anchored.relRange }),
        );
      }
      return { map, anns };
    };
    const walksFor = (count: number) => {
      const { map, anns } = annotate(count);
      const proto = Y.XmlFragment.prototype as unknown as { toArray: () => unknown[] };
      const original = proto.toArray;
      let walks = 0;
      proto.toArray = function (this: unknown) {
        if (this === body) walks += 1;
        return original.call(this);
      };
      try {
        const results = refreshAllRanges(anns, doc, map);
        expect(results.every((r) => r.kind === "ok")).toBe(true);
      } finally {
        proto.toArray = original;
      }
      return walks;
    };
    expect(walksFor(0)).toBe(0);
    expect(walksFor(5)).toBe(1);
    expect(walksFor(200)).toBe(1);
  });

  it("an anchor inside one large top-level list never indexes into the list", () => {
    const doc = makeMarkdownDoc(rep(N, (i) => `- item ${i}\n`));
    const list = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    expect(list.length).toBe(N);
    const text = extractText(doc);
    const listGets = spyOn("get", list);
    const { value: anchored, elapsed } = timed(() => {
      const at = toFlatOffset(text.lastIndexOf("item"));
      return anchoredRange(doc, at, toFlatOffset(at + 4));
    });
    expect(listGets()).toBe(0);
    expect(anchored.ok && anchored.fullyAnchored).toBe(true);
    expectWithinMs(elapsed, 1_000, "an anchor in a long list is linear in its length (#2624)");
  });

  it("stampClaudeAuthorshipWholeDoc never indexes into the body, on a fresh stamp or a re-stamp", () => {
    const doc = bigDoc();
    const body = doc.getXmlFragment("default");
    const bodyGets = spyOn("get", body);
    const { elapsed } = timed(() => {
      stampClaudeAuthorshipWholeDoc(doc);
      stampClaudeAuthorshipWholeDoc(doc); // the re-open path: every key already present
    });
    expect(bodyGets()).toBe(0);
    expect(doc.getMap(Y_MAP_AUTHORSHIP).size).toBe(N);
    expectWithinMs(elapsed, 3_000, "the whole-document stamp is linear in block count (#2624)");
  });

  it("flattenPlaintextBreaks never indexes, inserts or deletes on the body by index", () => {
    const doc = bigDoc();
    const body = doc.getXmlFragment("default");
    const before = extractText(doc);
    const counters = (["get", "insert", "delete"] as const).map((m) => spyOn(m, body));
    let elapsed = 0;
    withInternal(doc, () => {
      elapsed = timed(() => flattenPlaintextBreaks(doc)).elapsed;
    });
    expect(counters.map((count) => count())).toEqual([0, 0, 0]);
    // Every paragraph split in two; headings untouched.
    expect(body.length).toBe(N + (N * 9) / 10);
    expect(extractText(doc)).toBe(before);
    expectWithinMs(elapsed, 3_000, "the Save-As flatten is linear in block count (#2624)");
  });

  it("getOutline and getSection never index into the body", () => {
    const doc = bigDoc();
    const body = doc.getXmlFragment("default");
    const bodyGets = spyOn("get", body);
    const { value, elapsed } = timed(() => ({
      outline: getOutline(body),
      section: getSection(body, `h${N - 10}`),
    }));
    expect(bodyGets()).toBe(0);
    expect(value.outline).toHaveLength(N / 10);
    expect(value.outline.at(-1)?.index).toBe(N - 10);
    expect(value.section.found).toBe(true);
    expectWithinMs(elapsed, 2_000, "outline and section are linear in block count (#2624)");
  });
});

// ---------------------------------------------------------------------------
// Source scan
// ---------------------------------------------------------------------------

/**
 * `for (let i = …; i < x.length; …) { … x.get(i) … }` within the next four
 * lines. Catches the idiom #2610 and #2624 removed; it does not prove a type
 * is a Y type, which is what the allowlist's reasons are for.
 */
function indexedGetLoops(source: string): number {
  const lines = source.split("\n");
  let count = 0;
  const loop = /for \(let (\w+) = [^;]+; \1 < ([\w.]+)\.length;/;
  for (const [n, line] of lines.entries()) {
    if (/^\s*(\*|\/\/)/.test(line)) continue; // prose about the idiom is not the idiom
    const m = loop.exec(line);
    if (!m) continue;
    const [, v, obj] = m;
    const body = lines.slice(n, n + 5).join("\n");
    if (body.includes(`${obj}.get(${v})`)) count += 1;
  }
  return count;
}

/**
 * Every surviving index loop over a Y type's children in `src/server` and
 * `src/shared`, with the bound that makes it acceptable. A count, so a new loop
 * in an allowlisted file fails too.
 */
const ALLOWED_INDEXED_LOOPS: Record<string, { count: number; reason: string }> = {
  "src/shared/positions/ydoc.ts": {
    count: 1,
    reason: "childrenOf's detached-type fallback: toArray() reads an empty _start there",
  },
  "src/server/file-io/mdast-ydoc.ts": {
    count: 2,
    reason: "one listItem's children and one tableRow's cells: bounded by one item's width",
  },
};

describe("#2624 source scan: no index loop over a Y type's children", () => {
  it("only the allowlisted, bounded sites remain", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : e.name.endsWith(".ts")
            ? [join(dir, e.name)]
            : [],
      );
    const found: Record<string, number> = {};
    for (const file of [...walk(join(root, "src/server")), ...walk(join(root, "src/shared"))]) {
      const count = indexedGetLoops(readFileSync(file, "utf-8"));
      if (count > 0) found[relative(root, file).replace(/\\/g, "/")] = count;
    }
    const allowed = Object.fromEntries(
      Object.entries(ALLOWED_INDEXED_LOOPS).map(([file, { count }]) => [file, count]),
    );
    expect(found).toEqual(allowed);
  });

  it("the scan recognises the idiom it exists to catch", () => {
    expect(
      indexedGetLoops(
        "for (let i = 0; i < fragment.length; i++) {\n    const node = fragment.get(i);\n}",
      ),
    ).toBe(1);
    expect(
      indexedGetLoops("for (let j = 0; j < node.length; j += 1) {\n  x(node.get(j));\n}"),
    ).toBe(1);
    expect(indexedGetLoops("for (let i = 0; i < arr.length; i++) {\n  arr[i];\n}")).toBe(0);
  });
});
