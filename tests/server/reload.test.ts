/**
 * Tests for the file-reload workflow: verifying that when document content
 * is replaced in-place (as reloadFromDisk does), annotations survive via
 * refreshAllRanges + textSnapshot-based relocation.
 */

import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { loadMarkdown } from "../../src/server/file-io/markdown.js";
import { extractText, populateYDoc } from "../../src/server/mcp/document-model.js";
import {
  anchoredRange,
  refreshAllRanges,
  refreshRange,
  validateRange,
} from "../../src/server/positions.js";
import { relPosToFlatOffset } from "../../src/server/rel-pos-flat.js";
import { MCP_ORIGIN } from "../../src/shared/origins.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import type { Annotation } from "../../src/shared/types.js";
import { getAnnotationsMap, makeAnnotation, makeDoc } from "../helpers/ydoc-factory.js";

let doc: Y.Doc;

afterEach(() => {
  doc?.destroy();
});

describe("reload: content replacement preserves annotations", () => {
  it("refreshAllRanges keeps an annotation whose text moved, stripped of its dead anchor", () => {
    doc = makeDoc("Hello world");
    const map = getAnnotationsMap(doc);

    // Create an annotation on "world" (offset 6..11)
    const result = anchoredRange(doc, toFlatOffset(6), toFlatOffset(11), "world");
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const ann = makeAnnotation({
      id: "ann_reload_1",
      range: result.range,
      relRange: "relRange" in result ? result.relRange : undefined,
      textSnapshot: "world",
    });
    doc.transact(() => map.set(ann.id, ann), MCP_ORIGIN);

    // Simulate reload: replace content with slightly different text
    doc.transact(() => {
      populateYDoc(doc, "Hey world");
    }, MCP_ORIGIN);

    // "world" is now at offset 4..9
    const text = extractText(doc);
    expect(text).toBe("Hey world");

    const annotations = Array.from(map.values()) as Annotation[];
    const refreshed = refreshAllRanges(annotations, doc, map);

    expect(refreshed.length).toBe(1);
    // It does NOT follow "world" to 4..9 (#2631: this test's title used to say
    // it did). The stored offsets no longer hold the snapshot, so the dead
    // anchor is stripped and the range is left alone; finding moved text is
    // the snapshot relocation's job, tested below.
    const stored = map.get("ann_reload_1") as Annotation;
    expect(stored.range).toEqual({ from: 6, to: 11 });
    expect(stored.relRange).toBeUndefined();
  });

  it("textSnapshot-based relocation finds moved text after reload", () => {
    doc = makeDoc("The quick brown fox");
    const map = getAnnotationsMap(doc);

    // Annotation on "brown" (offset 10..15)
    const ann = makeAnnotation({
      id: "ann_relocate_1",
      range: { from: toFlatOffset(10), to: toFlatOffset(15) },
      textSnapshot: "brown",
    });
    doc.transact(() => map.set(ann.id, ann), MCP_ORIGIN);

    // Reload with text where "brown" moved
    doc.transact(() => {
      populateYDoc(doc, "A brown fox jumped quickly");
    }, MCP_ORIGIN);

    const text = extractText(doc);
    expect(text).toContain("brown");

    // validateRange should detect RANGE_MOVED
    const vr = validateRange(doc, ann.range.from, ann.range.to, {
      textSnapshot: "brown",
    });

    // "brown" moved from 10..15 to 2..7, so this is never `ok`.
    expect(vr).toEqual({
      ok: false,
      code: "RANGE_MOVED",
      resolvedFrom: 2,
      resolvedTo: 7,
    });
    if (vr.ok || vr.code !== "RANGE_MOVED") return;

    // Re-anchor at the new location
    const relocated = anchoredRange(doc, vr.resolvedFrom!, vr.resolvedTo!, "brown");
    expect(relocated.ok).toBe(true);
    if (!relocated.ok) return;
    expect(text.slice(relocated.range.from, relocated.range.to)).toBe("brown");
  });

  it("RANGE_GONE when annotated text is deleted entirely", () => {
    doc = makeDoc("Hello world");

    // Annotation on "world"
    const ann = makeAnnotation({
      id: "ann_gone_1",
      range: { from: toFlatOffset(6), to: toFlatOffset(11) },
      textSnapshot: "world",
    });

    // Reload without "world"
    doc.transact(() => {
      populateYDoc(doc, "Hello there");
    }, MCP_ORIGIN);

    const vr = validateRange(doc, ann.range.from, ann.range.to, {
      textSnapshot: "world",
    });

    expect(vr.ok).toBe(false);
    if (!vr.ok) {
      expect(vr.code).toBe("RANGE_GONE");
    }
  });
});

describe("reload: refreshRange dead relRange recovery", () => {
  it("strips dead relRange and re-anchors from flat offsets", () => {
    doc = makeDoc("Hello world");
    const map = getAnnotationsMap(doc);

    const result = anchoredRange(doc, toFlatOffset(0), toFlatOffset(5), "Hello");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect("relRange" in result && result.relRange).toBeDefined();
    const originalRelRange = "relRange" in result ? result.relRange : undefined;

    const ann = makeAnnotation({
      id: "ann_dead_rel",
      range: result.range,
      relRange: originalRelRange,
      textSnapshot: "Hello",
    });
    doc.transact(() => map.set(ann.id, ann), MCP_ORIGIN);

    doc.transact(() => {
      populateYDoc(doc, "Hello world reloaded");
    }, MCP_ORIGIN);

    // Preserving the dead relRange (vs. stripping/replacing it) blocks the
    // lazy re-attachment recovery path — see CLAUDE.md "Dead CRDT
    // RelativePositions must be stripped, not preserved".
    const refreshResult = refreshRange(ann, doc, map);
    expect(refreshResult.kind).toBe("repaired");

    const stored = map.get("ann_dead_rel") as Annotation;
    expect(stored.range).toEqual({ from: 0, to: 5 });
    expect(stored.relRange).toBeDefined();
    expect(stored.relRange).not.toEqual(originalRelRange);
    // Structural freshness check — independent of deep-equal serialization
    // semantics. A re-anchored relRange must resolve to a valid flat offset
    // in the new content (proves the strip-then-re-anchor path actually
    // produced a usable RelativePosition rather than a dead reference).
    expect(stored.relRange?.fromRel).toBeTruthy();
    expect(stored.relRange?.toRel).toBeTruthy();
    expect(relPosToFlatOffset(doc, stored.relRange!.fromRel)).toBe(0);
    expect(relPosToFlatOffset(doc, stored.relRange!.toRel)).toBe(5);
  });
});

describe("reload: markdown content reload", () => {
  it("preserves annotation through markdown reload with heading changes", () => {
    doc = new Y.Doc();
    loadMarkdown(doc, "# Title\n\nSome paragraph text here.");
    const map = getAnnotationsMap(doc);

    const text = extractText(doc);
    const paraStart = text.indexOf("Some");
    const paraEnd = paraStart + "Some paragraph".length;

    const result = anchoredRange(doc, toFlatOffset(paraStart), toFlatOffset(paraEnd));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const ann = makeAnnotation({
      id: "ann_md_reload",
      range: result.range,
      relRange: "relRange" in result ? result.relRange : undefined,
      textSnapshot: "Some paragraph",
    });
    doc.transact(() => map.set(ann.id, ann), MCP_ORIGIN);

    // Reload with modified heading but same paragraph
    doc.transact(() => {
      loadMarkdown(doc, "# New Title\n\nSome paragraph text here.");
    }, MCP_ORIGIN);

    const newText = extractText(doc);
    expect(newText).toContain("Some paragraph");

    const annotations = Array.from(map.values()) as Annotation[];
    const refreshed = refreshAllRanges(annotations, doc, map);
    expect(refreshed.length).toBe(1);

    // Verify annotation can be relocated via textSnapshot
    const stored = map.get("ann_md_reload") as Annotation;
    const vr = validateRange(doc, stored.range.from, stored.range.to, {
      textSnapshot: "Some paragraph",
    });

    // The heading grew by four characters, so the paragraph start moved from
    // 8 to 12 and the stored range no longer holds its snapshot: never `ok`.
    expect(vr).toEqual({
      ok: false,
      code: "RANGE_MOVED",
      resolvedFrom: 12,
      resolvedTo: 26,
    });
    if (vr.ok || vr.code !== "RANGE_MOVED") return;

    const relocated = anchoredRange(doc, vr.resolvedFrom!, vr.resolvedTo!, "Some paragraph");
    expect(relocated.ok).toBe(true);
    if (!relocated.ok) return;
    expect(newText.slice(relocated.range.from, relocated.range.to)).toBe("Some paragraph");
  });
});
