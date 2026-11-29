// #1068 (#576 v1.1): Tandem comment-type annotations → Word comments on
// .docx export. XML-level assertions answer the three open questions carried
// from #576 empirically:
//   1. docx@9.6 marker placement → import-side `calculateCommentRanges`
//      recomputes the exact exported offsets.
//   2. Inline reformatting (marks) inside a comment range does not shift the
//      recomputed anchors (flat offsets ignore marks).
//   3. An imported Word comment promoted to a Tandem comment round-trips with
//      the SAME deterministic `importAnnotationId`, so the existing inject
//      dedup + durable LWW merge converge instead of duplicating.
// Plus the privacy boundary: USER-authored note/highlight content and
// user-private content must never appear in any generated XML part. Imported
// Word comments (author:"import") are the exception — they round-trip back to
// their OWN .docx (file preservation, not Claude exposure); see the
// imported-comment-writeback tests below and ADR-027's 2026-06-17 revision.

import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { loadDocx } from "../../src/server/file-io/docx.js";
import {
  commentExportDowngrades,
  prepareExportComments,
} from "../../src/server/file-io/docx-comment-export.js";
import {
  calculateCommentRanges,
  extractDocxComments,
  importAnnotationId,
  injectCommentsAsAnnotations,
} from "../../src/server/file-io/docx-comments.js";
import { exportYDocToDocx } from "../../src/server/file-io/docx-export.js";
import { htmlToYDoc } from "../../src/server/file-io/docx-html.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { anchoredRange } from "../../src/server/positions.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";
import { toFlatOffset } from "../../src/shared/positions/index.js";
import type { Annotation, AnnotationReply } from "../../src/shared/types.js";
import { buildDocxWithComments } from "../helpers/docx-fixtures.js";

let doc: Y.Doc;
let idCounter = 0;

beforeEach(() => {
  idCounter = 0;
});

afterEach(() => {
  doc?.destroy();
  vi.restoreAllMocks();
});

/** Build a Y.Doc from HTML, the same way a .docx import lands content. */
function docFromHtml(html: string): Y.Doc {
  doc = new Y.Doc();
  htmlToYDoc(doc, html);
  return doc;
}

/** Insert an annotation into the doc's map (CRDT-anchored when possible). */
function addAnnotation(
  d: Y.Doc,
  from: number,
  to: number,
  overrides: Partial<Annotation> & Record<string, unknown> = {},
): string {
  const id = (overrides.id as string) ?? `test-ann-${idCounter++}`;
  const anchored = anchoredRange(d, toFlatOffset(from), toFlatOffset(to));
  const ann = {
    id,
    author: "claude",
    type: "comment",
    audience: "outbound",
    range: { from, to },
    content: "Comment body",
    status: "pending",
    timestamp: 1700000000000,
    rev: 1,
    ...(anchored.ok && anchored.fullyAnchored ? { relRange: anchored.relRange } : {}),
    ...overrides,
  };
  withInternal(d, () => d.getMap(Y_MAP_ANNOTATIONS).set(id, ann));
  return id;
}

function addReply(d: Y.Doc, reply: Partial<AnnotationReply> & { annotationId: string }): void {
  const full: AnnotationReply = {
    id: `reply-${idCounter++}`,
    author: "user",
    text: "reply text",
    timestamp: 1700000001000,
    rev: 1,
    ...reply,
  };
  withInternal(d, () => d.getMap(Y_MAP_ANNOTATION_REPLIES).set(full.id, full));
}

async function unzip(buffer: Buffer): Promise<JSZip> {
  return JSZip.loadAsync(buffer);
}

async function readPart(zip: JSZip, name: string): Promise<string | undefined> {
  return zip.file(name)?.async("text");
}

/** Concatenated text of every XML part in the zip (privacy leak scan). */
async function allXmlText(zip: JSZip): Promise<string> {
  const parts: string[] = [];
  for (const name of Object.keys(zip.files)) {
    if (zip.files[name].dir) continue;
    parts.push(await zip.files[name].async("text"));
  }
  return parts.join("\n");
}

/** Re-import an exported buffer the way Tandem opens a .docx. */
async function reimport(buffer: Buffer): Promise<Y.Doc> {
  const html = await loadDocx(buffer);
  const out = new Y.Doc();
  htmlToYDoc(out, html);
  return out;
}

// ---------------------------------------------------------------------------
// Emission + anchoring (open question 1)
// ---------------------------------------------------------------------------

describe("exportYDocToDocx — comment emission", () => {
  it("emits a pending comment annotation as a Word comment with range markers", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 6, 11, { content: "Tighten this" });

    const buffer = await exportYDocToDocx(d);
    const zip = await unzip(buffer);

    const commentsXml = await readPart(zip, "word/comments.xml");
    expect(commentsXml).toBeTruthy();
    expect(commentsXml).toContain("Tighten this");
    expect(commentsXml).toContain('w:author="Claude"');

    const documentXml = (await readPart(zip, "word/document.xml"))!;
    expect(documentXml).toContain("<w:commentRangeStart");
    expect(documentXml).toContain("<w:commentRangeEnd");
    expect(documentXml).toContain("<w:commentReference");

    // The import-side walker recomputes the EXACT offsets we anchored at.
    const ranges = calculateCommentRanges(documentXml);
    expect([...ranges.values()]).toEqual([{ from: 6, to: 11 }]);
  });

  it("round-trips through the real import path and anchors to the same text", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 6, 11, { content: "Tighten this" });

    const buffer = await exportYDocToDocx(d);
    const extracted = await extractDocxComments(buffer);
    expect(extracted).toHaveLength(1);
    expect(extracted[0].bodyText).toBe("Tighten this");

    const back = await reimport(buffer);
    expect(extractText(back).slice(extracted[0].from, extracted[0].to)).toBe("brave");
    back.destroy();
  });

  it("anchors comments inside headings (flat offsets include the heading prefix)", async () => {
    const d = docFromHtml("<h2>Title here</h2><p>Body</p>");
    // "## Title here" — "Title" is [3, 8).
    addAnnotation(d, 3, 8, { content: "On the title" });

    const buffer = await exportYDocToDocx(d);
    const documentXml = (await readPart(await unzip(buffer), "word/document.xml"))!;
    const ranges = calculateCommentRanges(documentXml);
    expect([...ranges.values()]).toEqual([{ from: 3, to: 8 }]);

    const back = await reimport(buffer);
    expect(extractText(back).slice(3, 8)).toBe("Title");
    back.destroy();
  });

  it("anchors a range spanning two paragraphs", async () => {
    const d = docFromHtml("<p>One two</p><p>Three four</p>");
    // flat: "One two\nThree four" — [4, 13) = "two\nThree"
    addAnnotation(d, 4, 13, { content: "Crosses blocks" });

    const buffer = await exportYDocToDocx(d);
    const documentXml = (await readPart(await unzip(buffer), "word/document.xml"))!;
    expect([...calculateCommentRanges(documentXml).values()]).toEqual([{ from: 4, to: 13 }]);

    const back = await reimport(buffer);
    expect(extractText(back).slice(4, 13)).toBe("two\nThree");
    back.destroy();
  });

  it("anchors comments after lists and inside complex documents", async () => {
    const d = docFromHtml(
      "<h1>Doc</h1><ul><li><p>alpha</p></li><li><p>beta</p></li></ul><p>Final paragraph</p>",
    );
    const flat = extractText(d);
    const from = flat.indexOf("Final");
    const to = from + "Final".length;
    addAnnotation(d, from, to, { content: "After the list" });

    const buffer = await exportYDocToDocx(d);
    const extracted = await extractDocxComments(buffer);
    expect(extracted).toHaveLength(1);

    const back = await reimport(buffer);
    expect(extractText(back).slice(extracted[0].from, extracted[0].to)).toBe("Final");
    back.destroy();
  });

  it("keeps anchors stable when the range contains inline formatting (open question 2)", async () => {
    const d = docFromHtml("<p>plain <strong>bold</strong> tail</p>");
    // [0, 15) = "plain bold tail" — spans across mark boundaries.
    addAnnotation(d, 0, 15, { content: "Formatted span" });

    const buffer = await exportYDocToDocx(d);
    const documentXml = (await readPart(await unzip(buffer), "word/document.xml"))!;
    expect([...calculateCommentRanges(documentXml).values()]).toEqual([{ from: 0, to: 15 }]);

    const back = await reimport(buffer);
    expect(extractText(back).slice(0, 15)).toBe("plain bold tail");
    back.destroy();
  });

  it("resolves drifted flat offsets from the CRDT relRange before anchoring", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    // Anchor "brave" with a live relRange...
    addAnnotation(d, 6, 11, { content: "Tighten this" });
    // ...then edit text BEFORE it so the stored flat offsets go stale.
    withInternal(d, () => {
      const p = d.getXmlFragment("default").get(0) as Y.XmlElement;
      const t = p.get(0) as Y.XmlText;
      t.insert(0, "XXXX ");
    });
    expect(extractText(d).slice(11, 16)).toBe("brave");

    const buffer = await exportYDocToDocx(d);
    const documentXml = (await readPart(await unzip(buffer), "word/document.xml"))!;
    // Markers follow the CRDT-resolved position, not the stale flat range.
    expect([...calculateCommentRanges(documentXml).values()]).toEqual([{ from: 11, to: 16 }]);
  });

  it("skips annotations whose ranges no longer resolve, without failing the save", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 6, 11, { content: "Good one" });
    // Out-of-bounds flat range with no CRDT anchor, and a snapshot the stored
    // slice contradicts: lazy re-anchoring is refused (#1764), so the flat
    // offsets reach the resolver still past the end. Without the snapshot the
    // lazy arm would clamp the range to the document's end (#2188).
    addAnnotation(d, 500, 510, {
      content: "Stale one",
      relRange: undefined,
      textSnapshot: "text that is no longer there",
    });

    const buffer = await exportYDocToDocx(d);
    const extracted = await extractDocxComments(buffer);
    expect(extracted).toHaveLength(1);
    expect(extracted[0].bodyText).toBe("Good one");
    expect(
      errSpy.mock.calls.some((args) => String(args[0]).includes("[docx-comment-export] Skipping")),
    ).toBe(true);
  });

  it("emits no comment entries when there is nothing to export", async () => {
    // Note: docx@9.x always writes an EMPTY word/comments.xml scaffold; the
    // assertion that matters is that no <w:comment> entries exist.
    const d = docFromHtml("<p>Hello</p>");
    const buffer = await exportYDocToDocx(d);
    expect(await extractDocxComments(buffer)).toHaveLength(0);
    const documentXml = (await readPart(await unzip(buffer), "word/document.xml"))!;
    expect(documentXml).not.toContain("commentRangeStart");
  });
});

// ---------------------------------------------------------------------------
// ADR-027 privacy gate
// ---------------------------------------------------------------------------

describe("exportYDocToDocx — ADR-027 privacy gate", () => {
  it("never emits note annotations or their content anywhere in the XML", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      type: "note",
      author: "user",
      audience: "private",
      content: "SECRET-NOTE-CONTENT",
    });

    const buffer = await exportYDocToDocx(d);
    expect(await extractDocxComments(buffer)).toHaveLength(0);
    expect(await allXmlText(await unzip(buffer))).not.toContain("SECRET-NOTE-CONTENT");
  });

  it("writes un-promoted imported Word comments back to the file (round-trip, not Claude exposure)", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      type: "note",
      author: "import",
      audience: "private",
      content: "REVIEWER-BODY",
      importSource: { author: "Alice", file: "review.docx", commentId: "7" },
    });

    const buffer = await exportYDocToDocx(d);
    // The import round-trips: it is content the user opened from THIS file and
    // expects to still be there on save (Bryan's directive). The byline is the
    // original reviewer; the original w:id is reused for re-import dedup.
    const reExtracted = await extractDocxComments(buffer);
    expect(reExtracted).toHaveLength(1);
    expect(reExtracted[0].commentId).toBe("7");
    expect(reExtracted[0].authorName).toBe("Alice");
    expect(reExtracted[0].bodyText).toBe("REVIEWER-BODY");
  });

  it("does NOT export an author:import record lacking importSource (provenance corroboration)", async () => {
    // The durable store's .passthrough() envelope leaves `author` its least-
    // validated field. A tampered/legacy record claiming author:"import" but
    // carrying user content (no importSource) must NOT bypass the gate, or it
    // leaks private content into a shared file. The carve-out requires BOTH.
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      type: "note",
      author: "import",
      audience: "private",
      content: "SMUGGLED-PRIVATE-CONTENT",
      // importSource deliberately absent
    });

    const buffer = await exportYDocToDocx(d);
    expect(await extractDocxComments(buffer)).toHaveLength(0);
    expect(await allXmlText(await unzip(buffer))).not.toContain("SMUGGLED-PRIVATE-CONTENT");
  });

  it("exports accepted/dismissed imports too (status is review state, not file content)", async () => {
    // Per the directive ("imported comments should not be dropped"), an import
    // round-trips regardless of pending/accepted/dismissed; only an explicit
    // delete (removal from the map) drops it. A user/Claude resolved comment
    // still drops (see the claude-resolved test above).
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      type: "note",
      author: "import",
      audience: "private",
      status: "dismissed",
      content: "DISMISSED-IMPORT-BODY",
      importSource: { author: "Bob", file: "review.docx", commentId: "9" },
    });

    expect(await allXmlText(await unzip(await exportYDocToDocx(d)))).toContain(
      "DISMISSED-IMPORT-BODY",
    );
  });

  it("never emits highlights", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      type: "highlight",
      author: "user",
      audience: "private",
      color: "yellow",
      content: "HIGHLIGHT-CONTENT",
    });

    const buffer = await exportYDocToDocx(d);
    expect(await extractDocxComments(buffer)).toHaveLength(0);
    expect(await allXmlText(await unzip(buffer))).not.toContain("HIGHLIGHT-CONTENT");
  });

  it("excludes private-audience and resolved comments", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, { content: "PRIVATE-COMMENT", audience: "private" });
    addAnnotation(d, 0, 5, { content: "ACCEPTED-COMMENT", status: "accepted" });
    addAnnotation(d, 0, 5, { content: "DISMISSED-COMMENT", status: "dismissed" });
    addAnnotation(d, 6, 11, { content: "PENDING-COMMENT" });

    const zip = await unzip(await exportYDocToDocx(d));
    const all = await allXmlText(zip);
    expect(all).toContain("PENDING-COMMENT");
    expect(all).not.toContain("PRIVATE-COMMENT");
    expect(all).not.toContain("ACCEPTED-COMMENT");
    expect(all).not.toContain("DISMISSED-COMMENT");
  });

  it("never emits a USER-authored private reply, even on an exported comment", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    const id = addAnnotation(d, 6, 11, { content: "Root comment" });
    addReply(d, { annotationId: id, text: "PUBLIC-REPLY", author: "claude" });
    // A user's private reply (e.g. typed on a note) is the user's own content
    // and never leaves Tandem — author !== "import", so the carve-out skips it.
    addReply(d, {
      annotationId: id,
      text: "USER-PRIVATE-REPLY",
      author: "user",
      private: true,
    });

    const zip = await unzip(await exportYDocToDocx(d));
    const all = await allXmlText(zip);
    expect(all).toContain("PUBLIC-REPLY");
    expect(all).not.toContain("USER-PRIVATE-REPLY");
  });

  // #2594: a reply is never sanitized, so `private` can arrive as a non-boolean;
  // `=== true` would have written these into the user's file.
  it.each(["true", 1, null])("never emits a user reply whose private is %j", async (value) => {
    const d = docFromHtml("<p>Hello brave world</p>");
    const id = addAnnotation(d, 6, 11, { content: "Root comment" });
    addReply(d, {
      annotationId: id,
      text: "FORGED-PRIVATE-REPLY",
      author: "user",
      private: value as unknown as boolean,
    });

    const all = await allXmlText(await unzip(await exportYDocToDocx(d)));
    expect(all).toContain("Root comment");
    expect(all).not.toContain("FORGED-PRIVATE-REPLY");
  });

  it("round-trips an imported (author:import) reply back to the file", async () => {
    // Imported Word reply threads came FROM the file and go back to it, even
    // though they're private (Claude-invisible). They flatten into the body.
    const d = docFromHtml("<p>Hello brave world</p>");
    const id = addAnnotation(d, 0, 5, {
      type: "note",
      author: "import",
      audience: "private",
      content: "ROOT-IMPORT-COMMENT",
      importSource: { author: "Alice", file: "review.docx", commentId: "3" },
    });
    addReply(d, {
      annotationId: id,
      text: "IMPORTED-REPLY-BODY",
      author: "import",
      private: true,
      importAuthor: "Bob",
    });

    const all = await allXmlText(await unzip(await exportYDocToDocx(d)));
    expect(all).toContain("ROOT-IMPORT-COMMENT");
    expect(all).toContain("IMPORTED-REPLY-BODY");
  });

  it("does NOT export an author:import reply lacking importAuthor (provenance corroboration)", async () => {
    // Symmetric with the annotation gate: author:"import" alone is insufficient
    // under the .passthrough() envelope. A private reply without the corroborating
    // importAuthor is untrusted and stays out of the file, even though its root
    // (a genuine import) round-trips.
    const d = docFromHtml("<p>Hello brave world</p>");
    const id = addAnnotation(d, 0, 5, {
      type: "note",
      author: "import",
      audience: "private",
      content: "ROOT-IMPORT-OK",
      importSource: { author: "Alice", file: "review.docx", commentId: "3" },
    });
    addReply(d, {
      annotationId: id,
      text: "UNCORROBORATED-REPLY",
      author: "import",
      private: true,
      // importAuthor deliberately absent
    });

    const all = await allXmlText(await unzip(await exportYDocToDocx(d)));
    expect(all).toContain("ROOT-IMPORT-OK");
    expect(all).not.toContain("UNCORROBORATED-REPLY");
  });
});

// ---------------------------------------------------------------------------
// Reply flattening (no commentsExtended.xml in docx@9.x)
// ---------------------------------------------------------------------------

describe("exportYDocToDocx — replies and suggestion text", () => {
  it("flattens non-private replies into the comment body with attribution", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    const id = addAnnotation(d, 6, 11, { content: "Root comment" });
    addReply(d, { annotationId: id, text: "I agree", author: "user", timestamp: 2 });
    addReply(d, { annotationId: id, text: "Done", author: "claude", timestamp: 3 });

    const zip = await unzip(await exportYDocToDocx(d));
    const commentsXml = (await readPart(zip, "word/comments.xml"))!;
    expect(commentsXml).toContain("Reply from User: I agree");
    expect(commentsXml).toContain("Reply from Claude: Done");
    // docx@9.x cannot write the threading part — replies are flattened.
    expect(zip.file("word/commentsExtended.xml")).toBeNull();
  });

  it("appends suggestedText as a labeled paragraph", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 6, 11, { content: "Wordy", suggestedText: "bold" });

    const commentsXml = (await readPart(
      await unzip(await exportYDocToDocx(d)),
      "word/comments.xml",
    ))!;
    expect(commentsXml).toContain("Suggested replacement: bold");
  });
});

// ---------------------------------------------------------------------------
// Import → promote → export → re-open idempotency (open question 3)
// ---------------------------------------------------------------------------

describe("exportYDocToDocx — import/export idempotency", () => {
  it("a promoted Word comment round-trips to the same importAnnotationId", async () => {
    // 1. Open a reviewer .docx the way Tandem does.
    const fixture = await buildDocxWithComments(1);
    const html = await loadDocx(fixture);
    doc = new Y.Doc();
    withInternal(doc, () => htmlToYDoc(doc, html));
    const comments = await extractDocxComments(fixture);
    injectCommentsAsAnnotations(doc, comments, "review.docx");

    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    const originalId = [...map.keys()][0];
    const note = map.get(originalId) as Annotation;
    expect(note.type).toBe("note");
    expect(note.importSource?.commentId).toBe("1");

    // 2. Promote it (mirrors client promoteToComment: keep id + importSource).
    withInternal(doc, () =>
      map.set(originalId, {
        ...note,
        type: "comment",
        author: "user",
        audience: "outbound",
        promotedFrom: "note",
        rev: (note.rev ?? 0) + 1,
      }),
    );

    // 3. Save → 4. extract from the saved file as the next open would.
    const buffer = await exportYDocToDocx(doc);
    const reExtracted = await extractDocxComments(buffer);
    expect(reExtracted).toHaveLength(1);
    const c = reExtracted[0];

    // Original w:id, author, and body survive the round-trip...
    expect(c.commentId).toBe("1");
    expect(c.authorName).toBe("Author1");
    expect(c.bodyText).toBe(note.content);

    // ...so the deterministic import id matches and inject dedups instead of
    // duplicating (the durable store then overlays the promoted record by id).
    expect(importAnnotationId(c.commentId, c.from, c.to, c.bodyText)).toBe(originalId);

    // 5. Simulate the next fresh open: inject into a re-imported doc and
    // verify the SAME key lands in the map (LWW merge converges on one record).
    const reopened = await reimport(buffer);
    injectCommentsAsAnnotations(reopened, reExtracted, "review.docx");
    const reopenedKeys = [...reopened.getMap(Y_MAP_ANNOTATIONS).keys()];
    expect(reopenedKeys).toEqual([originalId]);
    reopened.destroy();
  });

  it("an UNPROMOTED imported comment round-trips and re-imports without duplicating", async () => {
    // Bryan's directive: a plain open → (edit) → save must not drop reviewer
    // comments. Open a reviewer .docx, leave the comment an unpromoted private
    // note, save, and re-open from the saved bytes into a FRESH Y.Doc (what a
    // real reopen is — imported notes inject under `withInternal`, which the
    // durable-sync observer skips, so they are re-derived each open, not loaded).
    const fixture = await buildDocxWithComments(1);
    const html = await loadDocx(fixture);
    doc = new Y.Doc();
    withInternal(doc, () => htmlToYDoc(doc, html));
    const comments = await extractDocxComments(fixture);
    injectCommentsAsAnnotations(doc, comments, "review.docx");

    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    const originalId = [...map.keys()][0];
    const note = map.get(originalId) as Annotation;
    expect(note.type).toBe("note");
    expect(note.author).toBe("import");

    // Save WITHOUT promoting → the import is written back to the file...
    const buffer = await exportYDocToDocx(doc);
    const reExtracted = await extractDocxComments(buffer);
    expect(reExtracted).toHaveLength(1);
    expect(reExtracted[0].commentId).toBe(note.importSource?.commentId);
    expect(reExtracted[0].bodyText).toBe(note.content);

    // ...and reopening re-injects exactly ONE note with the SAME id (the
    // deterministic importAnnotationId converges; no duplicate accumulates).
    const reopened = await reimport(buffer);
    injectCommentsAsAnnotations(reopened, reExtracted, "review.docx");
    expect([...reopened.getMap(Y_MAP_ANNOTATIONS).keys()]).toEqual([originalId]);
    reopened.destroy();
  });

  it("allocates fresh non-colliding w:ids for Tandem-born comments", async () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      content: "Promoted",
      author: "user",
      importSource: { author: "Alice", file: "r.docx", commentId: "1" },
    });
    addAnnotation(d, 6, 11, { content: "Claude-born" });

    const prepared = prepareExportComments(d);
    expect(prepared).toHaveLength(2);
    const ids = prepared.map((p) => p.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids).toContain(1); // reused original Word id
  });

  it("reuses a large stored comment id but re-mints a negative one (#1693)", () => {
    // `reusableWordId` is keyed on "can this be written into a `w:id` and read
    // back as the same string". `1000000000` is inside the int32 window and the
    // predicate this replaced rejected it, so the promoted comment was written
    // back under a freshly minted id the import drift index had never seen and
    // re-imported as a ghost note beside the promotion (#1448).
    //
    // `-1` is the deliberate exclusion (#1693 review). Reusing it wrote
    // `w:id="-1"` into the user's saved file, and nothing in this tree
    // establishes that Word emits or reopens a negative `w:comment/@w:id` —
    // `verifyDocxRoundtrips` re-imports through mammoth, which is id-agnostic,
    // so the failure would have surfaced only in Word, after the overwrite, on a
    // green verdict. Re-minting is now free of the ghost it used to cost:
    // `reconcileImportCommentIds` points the stored id at what was written.
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      content: "Billion",
      author: "user",
      importSource: { author: "A", file: "f.docx", commentId: "1000000000" },
    });
    addAnnotation(d, 6, 11, {
      content: "Negative",
      author: "user",
      importSource: { author: "A", file: "f.docx", commentId: "-1" },
    });

    const prepared = prepareExportComments(d);
    expect(prepared).toHaveLength(2);
    expect(prepared.map((c) => c.id).sort((a, b) => a - b)).toEqual([1, 1000000000]);
    // The negative one is the re-minted one, not the reused one.
    expect(prepared.find((c) => c.bodyParagraphs[0] === "Negative")?.id).toBe(1);
  });

  it("never mints a w:id another stored record still claims (#1693)", () => {
    // `usedIds` used to be seeded from the EXPORTED set alone, so a record the
    // gates dropped kept its stored `importSource.commentId` and was invisible
    // to the allocator. `reconcileImportCommentIds` then wrote the minted id
    // onto the record it was minted for, and TWO records durably claimed one
    // `w:id` — the next open buckets both under it, logs a duplicate, keeps one
    // by its own preference rule, and can re-anchor the survivor onto the other
    // Word comment's content and body.
    const d = docFromHtml("<p>Hello brave world</p>");
    // Dropped by the status gate (`status !== "pending"`, and NOT an import
    // round-trip because promotion made the author "user"), so it never reaches
    // `resolved` — but it still stores `w:id` 1.
    addAnnotation(d, 0, 5, {
      content: "Resolved promotion",
      author: "user",
      status: "dismissed",
      promotedFrom: "note",
      importSource: { author: "A", file: "f.docx", commentId: "1" },
    });
    // Exported, and its stored id is not reusable, so it takes an allocated one.
    addAnnotation(d, 6, 11, {
      content: "Needs a fresh id",
      author: "user",
      promotedFrom: "note",
      importSource: { author: "A", file: "f.docx", commentId: "c-9182" },
    });

    const prepared = prepareExportComments(d);
    expect(prepared).toHaveLength(1);
    expect(prepared[0].bodyParagraphs[0]).toBe("Needs a fresh id");
    // 1 is spoken for. The allocator must walk past it.
    expect(prepared[0].id).not.toBe(1);
    expect(prepared[0].id).toBe(2);
  });

  it("skips a w:id claimed by a record whose range no longer resolves (#1693)", () => {
    // The same blind spot reached through the OTHER drop: a stored import record
    // that survives every gate and then fails range resolution. It is equally
    // invisible to an allocator seeded from `resolved`, and equally still holds
    // its stored id.
    // The document ends in a horizontal rule, which no anchor can land in, so
    // the lazy arm cannot re-anchor this snapshot-less record (an imported Word
    // comment carries no snapshot) and its range stays unresolvable. Ending in
    // a paragraph instead, #2188's clamp would park it at the end — next spec.
    const d = docFromHtml("<p>Hello brave world</p><hr>");
    addAnnotation(d, 0, 5, {
      content: "Unresolvable",
      author: "import",
      type: "note",
      audience: "private",
      importSource: { author: "A", file: "f.docx", commentId: "1" },
      range: { from: toFlatOffset(9000), to: toFlatOffset(9010) },
      relRange: undefined,
    });
    addAnnotation(d, 6, 11, {
      content: "Needs a fresh id",
      author: "user",
      promotedFrom: "note",
      importSource: { author: "A", file: "f.docx", commentId: "nc:x" },
    });

    const prepared = prepareExportComments(d);
    expect(prepared).toHaveLength(1);
    expect(prepared[0].bodyParagraphs[0]).toBe("Needs a fresh id");
    expect(prepared[0].id).not.toBe(1);
  });

  it("exports a snapshot-less import record past the end as a point at the end (#2188)", () => {
    // The realistic shape of the record above: an imported Word comment has no
    // snapshot, and on a document ending in a paragraph its range past the end
    // is clamped to {L, L} on the first refresh. That is where master put it
    // after any read had refreshed it; it now no longer depends on one.
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      content: "Was past the end",
      author: "import",
      type: "note",
      audience: "private",
      importSource: { author: "A", file: "f.docx", commentId: "1" },
      range: { from: toFlatOffset(9000), to: toFlatOffset(9010) },
      relRange: undefined,
    });

    const prepared = prepareExportComments(d);
    expect(prepared).toHaveLength(1);
    expect(prepared[0].bodyParagraphs[0]).toBe("Was past the end");
    expect(prepared[0].from).toBe(17);
    expect(prepared[0].to).toBe(17);
    expect(prepared[0].id).toBe(1);
  });

  it("writes one Word comment when two records name one stored w:id (#1693)", () => {
    // The ghost pair, collapsed at the last place before the bytes. Both records
    // pass the gates — the note through the `isImportRoundtrip` bypass, the
    // promotion as a pending outbound comment — so without the collapse the save
    // writes TWO Word comments for one original (#1448).
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      id: "zzz-ghost",
      content: "Imported body",
      author: "import",
      type: "note",
      audience: "private",
      importSource: { author: "A", file: "f.docx", commentId: "1" },
    });
    addAnnotation(d, 0, 5, {
      id: "aaa-promotion",
      content: "Promoted body",
      author: "user",
      promotedFrom: "note",
      importSource: { author: "A", file: "f.docx", commentId: "1" },
    });

    const prepared = prepareExportComments(d);
    expect(prepared).toHaveLength(1);
    // The user's promotion wins, not the raw import note — and not whichever
    // record Y.Map happened to iterate first.
    expect(prepared[0].bodyParagraphs[0]).toBe("Promoted body");
    expect(prepared[0].id).toBe(1);
  });

  it("flattens the suppressed record's replies into the comment it collapsed into (#1693)", () => {
    // The collapse must not cost the user content. `exportableReplies` matches
    // strictly on `reply.annotationId`, so a reply parented to the record the
    // collapse drops reaches neither the saved `.docx` nor the comment-loss
    // advisory (which counts range failures, not this) — a silent loss, and a
    // regression against the pre-collapse behaviour where both records exported
    // and the reply survived on the ghost's comment. It is reachable after
    // promote → external Word edit → cold open, where the colleague's new Word
    // reply lands on the freshly injected ghost rather than on the promotion.
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      id: "zzz-ghost",
      content: "Imported body",
      author: "import",
      type: "note",
      audience: "private",
      importSource: { author: "Rita", file: "f.docx", commentId: "1" },
    });
    addAnnotation(d, 0, 5, {
      id: "aaa-promotion",
      content: "Promoted body",
      author: "user",
      promotedFrom: "note",
      importSource: { author: "Rita", file: "f.docx", commentId: "1" },
    });
    // The colleague's Word reply, on the record that loses the collapse.
    addReply(d, {
      annotationId: "zzz-ghost",
      author: "import",
      importAuthor: "Rita",
      private: true,
      text: "Please clarify",
      timestamp: 1700000002000,
    });
    // ...and one on the winner, so the ordering claim is testable.
    addReply(d, { annotationId: "aaa-promotion", text: "On it", timestamp: 1700000001000 });

    const prepared = prepareExportComments(d);
    expect(prepared).toHaveLength(1);
    expect(prepared[0].suppressedAnnotationIds).toEqual(["zzz-ghost"]);
    const body = prepared[0].bodyParagraphs.join("\n");
    expect(body).toContain("Please clarify");
    // Oldest-first across the MERGED set, not one record's replies after the
    // other's — the thread is one thread once the comment is one comment.
    expect(body.indexOf("On it")).toBeLessThan(body.indexOf("Please clarify"));
    // And the count stays honest about the bytes: both replies were flattened,
    // so both are reported.
    expect(prepared[0].flattenedReplies).toBe(2);
    expect(commentExportDowngrades(prepared, { unresolved: 0, malformed: 0 }).downgrades).toEqual([
      "2 comment replies flattened into their parent comments (Word reply threads aren't supported)",
    ]);
  });

  it("keeps both when the shared stored id may be a truncation (#1693)", () => {
    // The injectivity boundary, and the direction it fails in. A stored id AT or
    // PAST `IMPORT_COMMENT_ID_MAX` may be the prefix of a longer `w:id`, so two
    // records naming it can be two DISTINCT Word comments — collapsing them
    // would delete one from the user's file. `keysDriftIndex` refuses to key
    // them, here exactly as it does in the import drift index, and the duplicate
    // is accepted instead.
    const d = docFromHtml("<p>Hello brave world</p>");
    const truncated = "c".repeat(32);
    addAnnotation(d, 0, 5, {
      content: "First comment",
      author: "import",
      type: "note",
      audience: "private",
      importSource: { author: "A", file: "f.docx", commentId: truncated },
    });
    addAnnotation(d, 6, 11, {
      content: "Second comment",
      author: "user",
      promotedFrom: "note",
      importSource: { author: "A", file: "f.docx", commentId: truncated },
    });

    const prepared = prepareExportComments(d);
    expect(prepared).toHaveLength(2);
    expect(new Set(prepared.map((c) => c.id)).size).toBe(2);
  });

  it("does not reuse non-canonical or hostile stored comment ids", () => {
    const d = docFromHtml("<p>Hello brave world</p>");
    addAnnotation(d, 0, 5, {
      content: "Weird id",
      importSource: { author: "A", file: "f.docx", commentId: "01" },
    });
    addAnnotation(d, 6, 11, {
      content: "Huge id",
      importSource: { author: "A", file: "f.docx", commentId: "99999999999999" },
    });

    // Both are still refused, and for the right reason after #1693: "01"
    // re-serializes as `1` (so the stored key and the written key would
    // diverge) and "99999999999999" is past the int32 ceiling.
    const prepared = prepareExportComments(d);
    expect(prepared.map((p) => p.id).sort()).toEqual([1, 2]);
  });
});

// ---------------------------------------------------------------------------
// Export downgrades (#1142 G3) — the two previously-unreported outcomes
// ---------------------------------------------------------------------------

describe("commentExportDowngrades", () => {
  it("counts flattened replies at the flattening site, so the count can't drift", async () => {
    const d = docFromHtml("<p>Hello world text</p>");
    const id = addAnnotation(d, 6, 11, { content: "Parent" });
    addReply(d, { annotationId: id, text: "first" });
    addReply(d, { annotationId: id, text: "second" });

    const comments = prepareExportComments(d);
    expect(comments).toHaveLength(1);
    expect(comments[0].flattenedReplies).toBe(2);

    const { downgrades, integrity } = commentExportDowngrades(comments, {
      unresolved: 0,
      malformed: 0,
    });
    expect(downgrades).toEqual([
      "2 comment replies flattened into their parent comments (Word reply threads aren't supported)",
    ]);
    expect(integrity).toEqual([]);
  });

  it("MEASURES the reported count against the bytes actually written", async () => {
    // The honesty claim is that the number describes the saved file. Prove it
    // rather than asserting it: every flattened reply must appear in the
    // comments.xml the exporter produced.
    const d = docFromHtml("<p>Hello world text</p>");
    const id = addAnnotation(d, 6, 11, { content: "Parent" });
    addReply(d, { annotationId: id, text: "alpha-reply" });
    addReply(d, { annotationId: id, text: "beta-reply" });

    const reported = commentExportDowngrades(prepareExportComments(d), {
      unresolved: 0,
      malformed: 0,
    });
    const xml = (await readPart(await unzip(await exportYDocToDocx(d)), "word/comments.xml")) ?? "";
    const written = (xml.match(/Reply from /g) ?? []).length;

    expect(reported.downgrades[0]).toContain(`${written} comment replies`);
    expect(written).toBe(2);
  });

  it("excludes a user-authored private reply — matching the export gate exactly", async () => {
    const d = docFromHtml("<p>Hello world text</p>");
    const id = addAnnotation(d, 6, 11, { content: "Parent" });
    addReply(d, { annotationId: id, text: "public" });
    addReply(d, { annotationId: id, text: "private", private: true });

    const comments = prepareExportComments(d);
    // The private reply is never written, so it is never "flattened".
    expect(comments[0].flattenedReplies).toBe(1);
  });

  it("counts an IMPORTED private reply, which does round-trip to the file", async () => {
    const d = docFromHtml("<p>Hello world text</p>");
    const id = addAnnotation(d, 6, 11, {
      author: "import",
      type: "note",
      audience: "private",
      importSource: { author: "Reviewer", file: "src.docx" },
    });
    addReply(d, {
      annotationId: id,
      author: "import",
      importAuthor: "Reviewer",
      private: true,
      text: "imported reply",
    });

    expect(prepareExportComments(d)[0].flattenedReplies).toBe(1);
  });

  it("routes unanchorable comments to the INTEGRITY channel with a restore prompt", async () => {
    // Not an announced downgrade: the comment vanishes from the file, and
    // restore is the correct remedy — so it must not be folded into the calm
    // "N features simplified" count.
    const { downgrades, integrity } = commentExportDowngrades([], { unresolved: 2, malformed: 0 });
    expect(downgrades).toEqual([]);
    expect(integrity).toEqual([
      "2 comments were dropped because their location could no longer be found — " +
        "the original version of this file is backed up and can be restored",
    ]);
  });

  it("reports a malformed record SEPARATELY, not as a location failure", async () => {
    // The malformed check runs BEFORE the ADR-027 type gate, so it also catches
    // records that could never have been exported (a corrupted highlight, say).
    // Folding it into the "location could no longer be found" count would tell
    // the user a comment vanished when nothing of the sort happened.
    const { integrity } = commentExportDowngrades([], { unresolved: 0, malformed: 1 });
    expect(integrity).toHaveLength(1);
    expect(integrity[0]).toContain("1 damaged annotation record");
    expect(integrity[0]).not.toContain("location could no longer be found");
  });

  it("keeps the two skip kinds on separate lines when both occur", async () => {
    const { integrity } = commentExportDowngrades([], { unresolved: 2, malformed: 1 });
    expect(integrity).toHaveLength(2);
    expect(integrity[0]).toContain("2 comments were dropped");
    expect(integrity[1]).toContain("1 damaged annotation record");
  });

  it("counts a malformed record at all — the fourth, previously silent drop", async () => {
    const d = docFromHtml("<p>Hello world text</p>");
    // A durable record that lost its range: rejected by isAnnotationShaped
    // before any of the three resolve-failure sites, with no log at all.
    withInternal(d, () =>
      d.getMap(Y_MAP_ANNOTATIONS).set("broken", { id: "broken", content: "x" }),
    );
    const reasons: string[] = [];
    prepareExportComments(d, (r) => reasons.push(r));
    expect(reasons).toEqual(["malformed"]);
  });

  it("emits nothing when there is nothing to report, even with comments present", async () => {
    // The zero-guard that matters: a doc WITH comments but no replies and no
    // drops must leave the notice empty, or the banner arms on every save.
    const d = docFromHtml("<p>Hello world text</p>");
    addAnnotation(d, 6, 11, { content: "Plain" });
    const { downgrades, integrity } = commentExportDowngrades(prepareExportComments(d), {
      unresolved: 0,
      malformed: 0,
    });
    expect(downgrades).toEqual([]);
    expect(integrity).toEqual([]);
  });

  it("pluralizes both lines at 1", async () => {
    const d = docFromHtml("<p>Hello world text</p>");
    const id = addAnnotation(d, 6, 11, { content: "Parent" });
    addReply(d, { annotationId: id, text: "only" });
    const { downgrades, integrity } = commentExportDowngrades(prepareExportComments(d), {
      unresolved: 1,
      malformed: 0,
    });
    expect(downgrades[0]).toBe(
      "1 comment reply flattened into its parent comment (Word reply threads aren't supported)",
    );
    expect(integrity[0]).toContain("1 comment was dropped because its location");
  });

  it("never names a replier or an annotation id", async () => {
    const d = docFromHtml("<p>Hello world text</p>");
    const id = addAnnotation(d, 6, 11, { id: "ann-secret-id", content: "Parent" });
    addReply(d, { annotationId: id, author: "import", importAuthor: "Dana Q Counsel", text: "x" });
    const { downgrades, integrity } = commentExportDowngrades(prepareExportComments(d), {
      unresolved: 3,
      malformed: 0,
    });
    const blob = JSON.stringify([...downgrades, ...integrity]);
    expect(blob).not.toContain("Dana");
    expect(blob).not.toContain("Counsel");
    expect(blob).not.toContain("ann-secret-id");
  });
});
