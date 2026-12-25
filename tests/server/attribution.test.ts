/**
 * The AI's colours and unfinished direct-edit reviews when a document's content
 * is replaced, and when its tab is closed and opened again (#1517).
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  unwatchFile: vi.fn(),
}));

import { docHash } from "../../src/server/annotations/doc-hash.js";
import {
  applyAttribution,
  captureAttribution,
  survivingParts,
} from "../../src/server/documents/attribution.js";
import {
  applyClosedRecord,
  closedRecordOf,
  forgetAllClosed,
  forgetClosed,
  parseClosedRecord,
  recordName,
  sweepClosed,
} from "../../src/server/documents/closed-attribution.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import {
  reloadDocumentFromMarkdown,
  resolveExternalConflict,
} from "../../src/server/documents/reload-family.js";
import { loadMarkdown } from "../../src/server/file-io/markdown.js";
import {
  stampClaudeAuthorshipWholeDoc,
  stampClaudeRange,
} from "../../src/server/mcp/authorship-stamp.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import {
  closeDocumentById,
  getOpenDocs,
  renameDocument,
  saveDocumentToDisk,
} from "../../src/server/mcp/document-service.js";
import { SESSION_DIR } from "../../src/server/platform.js";
import { saveSession } from "../../src/server/session/manager.js";
import { cleanupSessions } from "../../src/server/session/session-sweep.js";
import { getDocument, removeDocument } from "../../src/server/yjs/provider.js";
import { SESSION_MAX_AGE, Y_MAP_AUTHORSHIP } from "../../src/shared/constants.js";
import { locate } from "../../src/shared/direct-edits/locate.js";
import { directEditsOf, plainText } from "../../src/shared/direct-edits/record.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import { aiEdit } from "../helpers/ai-edit.js";
import {
  bodySignature,
  setReviewDirectEdits,
  signatureWithEditsUndone,
} from "../helpers/direct-edits.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function markdownDoc(md: string): Y.Doc {
  const doc = new Y.Doc();
  withInternal(doc, () => loadMarkdown(doc, md));
  return doc;
}

function colour(doc: Y.Doc, target: string): void {
  const from = extractText(doc).indexOf(target);
  expect(from, target).toBeGreaterThanOrEqual(0);
  stampClaudeRange(doc, toFlatOffset(from), toFlatOffset(from + target.length));
}

/** What reads as the AI's, in document order. */
function aiText(doc: Y.Doc): string[] {
  const { text, spans } = captureAttribution(doc);
  return spans
    .filter((s) => s.author === "claude")
    .sort((a, b) => a.from - b.from)
    .map((s) => text.slice(s.from, s.to));
}

/** Replace the content as a reload does, colours carried over. */
function swap(doc: Y.Doc, md: string): void {
  withInternal(doc, () => {
    const attribution = captureAttribution(doc);
    loadMarkdown(doc, md);
    applyAttribution(doc, attribution);
  });
}

describe("colours across a content swap", () => {
  const MD = "# Title\n\nfirst paragraph\n\n- one\n- two\n\n| a | b |\n| - | - |\n| c | d |";

  it("keeps them where the text is unchanged, at any depth", () => {
    const doc = markdownDoc(MD);
    for (const target of ["Title", "paragraph", "two", "c"]) colour(doc, target);
    swap(doc, `intro\n\n${MD}\n\nend`);
    expect(aiText(doc)).toEqual(["Title", "paragraph", "two", "c"]);
  });

  it("drops the changed part of a coloured stretch and keeps the rest", () => {
    const doc = markdownDoc("alpha beta gamma\n\nother");
    colour(doc, "alpha beta gamma");
    swap(doc, "alpha BETA gamma\n\nother");
    expect(aiText(doc)).toEqual(["alpha ", " gamma"]);
  });

  it("gives inserted text no colour", () => {
    const doc = markdownDoc("alpha gamma");
    colour(doc, "alpha gamma");
    swap(doc, "alpha beta gamma");
    expect(aiText(doc).join("|")).not.toContain("beta");
    expect(aiText(doc).join("").length).toBe("alpha gamma".length);
  });

  it.each([
    ["bananas and kiwis", "bananas and OUTSIDE2 plums", ["bananas and "]],
    ["an unhappy end", "an happy end", ["an ", " end"]],
    ["one word", "one words", ["one "]],
    ["one two", "one, two", ["one", " two"]],
    ["\u8bed\u6587\u8bfe\u672c", "\u8bed\u6570\u8bfe\u672c", ["\u8bed", "\u8bfe\u672c"]],
  ])("a word another program changed loses its colour whole: %s", (was, now, kept) => {
    const doc = markdownDoc(was);
    colour(doc, was);
    swap(doc, now);
    expect(aiText(doc)).toEqual(kept);
  });

  it("cuts one stretch at the blocks it covers", () => {
    const doc = markdownDoc("one\n\n## two\n\nthree");
    withInternal(doc, () =>
      doc.getMap(Y_MAP_AUTHORSHIP).set("flat", {
        id: "flat",
        author: "claude",
        range: { from: 0, to: extractText(doc).length },
        timestamp: 1,
      }),
    );
    swap(doc, "one\n\n## two\n\nthree");
    expect(aiText(doc)).toEqual(["one", "two", "three"]);
    expect([...doc.getMap(Y_MAP_AUTHORSHIP).keys()].sort()).toEqual(["flat", "flat#1", "flat#2"]);
  });

  it("maps a stretch around several changes", () => {
    const span = { id: "x", author: "claude", timestamp: 1, from: 10, to: 30 } as const;
    const parts = survivingParts(span, [
      { oldFrom: 0, oldTo: 2, newFrom: 0, newTo: 5 },
      { oldFrom: 12, oldTo: 14, newFrom: 15, newTo: 15 },
      { oldFrom: 20, oldTo: 20, newFrom: 21, newTo: 24 },
      { oldFrom: 28, oldTo: 40, newFrom: 32, newTo: 33 },
    ]);
    expect(parts.map((p) => [p.from, p.to])).toEqual([
      [13, 15],
      [15, 21],
      [24, 32],
    ]);
  });
});

describe("the record of a closed file", () => {
  it("puts colours back line by line, and drops a changed line's", () => {
    const doc = markdownDoc("alpha beta\n\ngamma delta\n\nomega");
    for (const target of ["beta", "delta", "omega"]) colour(doc, target);
    const record = closedRecordOf(doc, NOW);
    const next = markdownDoc("new\n\nalpha beta\n\ngamma  Delta\n\nomega");
    applyClosedRecord(next, parseClosedRecord(JSON.stringify(record), NOW)!);
    expect(aiText(next)).toEqual(["beta", "omega"]);
  });

  it("holds none of the document's text", () => {
    const doc = markdownDoc("a very secret sentence\n\nanother");
    colour(doc, "secret");
    expect(JSON.stringify(closedRecordOf(doc, NOW))).not.toMatch(/secret|sentence|another/);
  });

  it("is nothing for a document the AI never touched", () => {
    expect(closedRecordOf(markdownDoc("alpha"), NOW)).toBeNull();
  });

  it.each([
    "",
    "null",
    "[]",
    '{"version":2}',
    '{"version":1,"savedAt":1,"salt":"s","lines":[1],"ai":[],"edits":[]}',
    '{"version":1,"savedAt":1,"salt":"s","lines":[],"ai":[[0,5,2]],"edits":[]}',
    '{"version":1,"savedAt":1,"salt":"s","lines":[],"ai":[[0,-1,2]],"edits":[]}',
    '{"version":1,"savedAt":1,"salt":"s","lines":[],"ai":[],"edits":{}}',
  ])("refuses %j", (raw) => {
    expect(parseClosedRecord(raw, 1)).toBeNull();
  });

  it("ignores colours that point outside the document", () => {
    const doc = markdownDoc("alpha");
    colour(doc, "alpha");
    const record = closedRecordOf(doc, NOW)!;
    const next = markdownDoc("alpha");
    applyClosedRecord(next, {
      ...record,
      ai: [
        [0, 2, 900],
        [7, 0, 3],
      ],
    });
    expect(aiText(next)).toEqual(["pha"]);
  });
});

describe("carrying repeated and changed edits over", () => {
  beforeEach(() => setReviewDirectEdits(true));
  afterEach(() => setReviewDirectEdits(false));

  const reopened = (doc: Y.Doc, md: string) => {
    const next = markdownDoc(md);
    applyClosedRecord(next, parseClosedRecord(JSON.stringify(closedRecordOf(doc, NOW)), NOW)!);
    return next;
  };

  it("finds the right one of several places that read the same", () => {
    const doc = markdownDoc("- status: open\n- status: done\n- status: open");
    aiEdit(doc, "done", "open");
    const same = "- status: open\n- status: open\n- status: open";
    const next = reopened(doc, same);
    const [edit] = directEditsOf(next);
    expect(edit.twin).toBe(true);
    expect(locate(next, edit)?.path).toEqual([0, 1, 0]);
    // One fewer: there is no telling which one went.
    expect(directEditsOf(reopened(doc, "- status: open\n- status: open"))).toEqual([]);
    swap(doc, same);
    expect(locate(doc, directEditsOf(doc)[0])?.path).toEqual([0, 1, 0]);
  });

  it("still finds an edit whose neighbours the user changed first", () => {
    const doc = markdownDoc("one two three");
    aiEdit(doc, "two", "2");
    withBrowser(doc, () => {
      const text = (doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(4, "and ");
    });
    const next = reopened(doc, "one and 2 three");
    expect(locate(next, directEditsOf(next)[0])).toMatchObject({ from: 8, to: 9 });
  });

  it("still lists an edit the user had typed over, for its earlier text", () => {
    const doc = markdownDoc("one two three");
    aiEdit(doc, "two", "twenty");
    withBrowser(doc, () => {
      const text = (doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(6, "XX");
    });
    const next = reopened(doc, extractText(doc));
    const [edit] = directEditsOf(next);
    expect(plainText(edit.before ?? [])).toBe("two");
    expect(locate(next, edit)).toBeNull();
    swap(next, `${extractText(doc)}\n\nmore`);
    expect(directEditsOf(next)).toHaveLength(1);
  });

  it("keeps the colour of every piece of an entry that was split before", () => {
    const doc = markdownDoc("aaa bbb ccc\n\nother");
    const map = doc.getMap("authorship");
    colour(doc, "aaa");
    const [[id, entry]] = [...map.entries()] as [string, { id: string }][];
    colour(doc, "ccc");
    const [last] = [...map.keys()].filter((key) => key !== id);
    withInternal(doc, () => {
      const piece = map.get(last) as object;
      map.delete(last);
      map.set(`${id}#1`, { ...piece, id: `${id}#1` });
      // The first piece covers two blocks after all, so it is cut again.
      map.set(id, { ...entry, relRange: undefined, range: { from: 0, to: 17 } });
    });
    const covered = aiText(doc).join("").length;
    swap(doc, "aaa bbb ccc\n\nother\n\nnew");
    expect(aiText(doc).join("").length).toBeGreaterThanOrEqual(covered - 1);
    expect(aiText(doc)).toContain("ccc");
  });
});

it("never takes a file name from a request (#1517)", async () => {
  expect(recordName("/tmp/a.md")).toMatch(/^[0-9a-f]{64}\.json$/);
  expect(recordName("upload://abc/x")).toBeNull();
  expect(recordName("upload://x\\..\\..\\..\\.claude/x")).toBeNull();
  const bait = path.join(SESSION_DIR, "closed", "upload_abc.json");
  await fs.mkdir(path.dirname(bait), { recursive: true });
  await fs.writeFile(bait, "{}");
  await forgetClosed("upload://abc/x");
  expect(await fs.readFile(bait, "utf-8")).toBe("{}");
  await fs.rm(bait);
});

describe("closing a tab and opening the file again", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    clearOpenDocs();
    setReviewDirectEdits(true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-attribution-"));
    file = path.join(dir, "note.md");
  });

  afterEach(async () => {
    setReviewDirectEdits(false);
    clearOpenDocs();
    await forgetAllClosed();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const recordPath = (of = file) => path.join(SESSION_DIR, "closed", `${docHash(of)}.json`);
  const exists = (p: string) =>
    fs.stat(p).then(
      () => true,
      () => false,
    );

  async function open() {
    const { documentId } = await openFromDisk(file);
    return { id: documentId, doc: getDocument(documentId)! };
  }

  /** Open the file, let the AI replace `target`, save, and close the tab. */
  async function editAndClose(md: string, target: string, newText: string) {
    await fs.writeFile(file, md);
    const { id, doc } = await open();
    const original = bodySignature(doc);
    aiEdit(doc, target, newText);
    colour(doc, newText);
    await saveDocumentToDisk(id, "manual");
    expect((await closeDocumentById(id)).success).toBe(true);
    return original;
  }

  it("keeps the colours and the waiting edit", async () => {
    const original = await editAndClose("one two three\n\nfour", "two", "2 and more");
    const { doc } = await open();
    expect(aiText(doc)).toEqual(["2 and more"]);
    expect(directEditsOf(doc)).toHaveLength(1);
    expect(signatureWithEditsUndone(doc)).toBe(original);
  });

  it("follows the text when another program changed other lines", async () => {
    await editAndClose("one two three\n\nfour", "two", "2 and more");
    await fs.writeFile(file, "zero\n\none 2 and more three\n\nFOUR\n");
    const { doc } = await open();
    expect(aiText(doc)).toEqual(["2 and more"]);
    const [edit] = directEditsOf(doc);
    expect(locate(doc, edit)?.path).toEqual([1]);
  });

  it("drops both when another program changed that line", async () => {
    await editAndClose("one two three\n\nfour", "two", "2 and more");
    await fs.writeFile(file, "one 2 or more three\n\nfour\n");
    const { doc } = await open();
    expect(aiText(doc)).toEqual([]);
    expect(directEditsOf(doc)).toEqual([]);
  });

  it("does not bring back an edit that was kept before the last close", async () => {
    await editAndClose("one two three", "two", "2 and more");
    const { id, doc } = await open();
    const [edit] = directEditsOf(doc);
    withInternal(doc, () => doc.getMap("directEdits").delete(edit.id));
    await closeDocumentById(id);
    expect(directEditsOf((await open()).doc)).toEqual([]);
  });

  it("waits for a close that is still writing", async () => {
    await fs.writeFile(file, "one two three");
    const { id, doc } = await open();
    colour(doc, "two");
    const closing = closeDocumentById(id);
    while (getOpenDocs().has(id)) await new Promise((r) => setImmediate(r));
    const { doc: again } = await open();
    await closing;
    expect(aiText(again)).toEqual(["two"]);
  });

  it("forgets the file when there is nothing left to remember", async () => {
    await editAndClose("one two three", "two", "2 and more");
    expect(await exists(recordPath())).toBe(true);
    await fs.writeFile(file, "all new\n");
    await closeDocumentById((await open()).id);
    expect(await exists(recordPath())).toBe(false);
  });

  it("forgets on request, and moves with a rename", async () => {
    await editAndClose("one two three", "two", "2 and more");
    await forgetClosed(file);
    expect(await exists(recordPath())).toBe(false);

    await editAndClose("one two three", "two", "2 and more");
    const { id } = await open();
    expect((await renameDocument(id, "other.md")).status).toBe("renamed");
    expect(await exists(recordPath())).toBe(false);
    await closeDocumentById(id);
    file = path.join(dir, "other.md");
    expect(aiText((await open()).doc)).toEqual(["2 and more"]);
  });

  it("carries them from a session whose file changed", async () => {
    await fs.writeFile(file, "one two three\n\nfour");
    const { id, doc } = await open();
    aiEdit(doc, "two", "2 and more");
    colour(doc, "2 and more");
    await saveDocumentToDisk(id, "manual");
    await saveSession(file, "md", doc, { dirty: false });
    clearOpenDocs();
    await fs.writeFile(file, "zero\n\none 2 and more three\n");
    await fs.utimes(file, new Date(), new Date(Date.now() + 60_000));
    const { doc: again } = await open();
    expect(aiText(again)).toEqual(["2 and more"]);
  });

  it("still reads the closed file's record when a session came out empty", async () => {
    await editAndClose("one two three", "two", "2 and more");
    const { id } = await open();
    await closeDocumentById(id);
    removeDocument(id); // No server here to drop the closed document itself.
    await saveSession(file, "md", new Y.Doc(), { dirty: false });
    expect(await exists(recordPath())).toBe(true);
    expect(aiText((await open()).doc)).toEqual(["2 and more"]);
  });

  it("carries both through an edit in source view and a reload from disk", async () => {
    await fs.writeFile(file, "one two three\n\nfour");
    const { id, doc } = await open();
    aiEdit(doc, "two", "2 and more");
    colour(doc, "2 and more");
    await reloadDocumentFromMarkdown(id, "start\n\none 2 and more three\n\nfour\n");
    expect(aiText(getDocument(id)!)).toEqual(["2 and more"]);
    expect(directEditsOf(getDocument(id)!)).toHaveLength(1);
    await fs.writeFile(file, "one 2 and more three\n\nfive\n");
    await resolveExternalConflict(id, "reload");
    expect(aiText(getDocument(id)!)).toEqual(["2 and more"]);
    const [edit] = directEditsOf(getDocument(id)!);
    expect(plainText(edit.before ?? [])).toBe("two");
    expect(locate(getDocument(id)!, edit)).not.toBeNull();
  });

  it("drops the removed text after 30 days, and the colours after a year", async () => {
    await editAndClose("one two three", "two", "2 and more");
    const age = async (days: number) => {
      const record = JSON.parse(await fs.readFile(recordPath(), "utf-8"));
      const then = Date.now() - days * DAY;
      await fs.writeFile(recordPath(), JSON.stringify({ ...record, savedAt: then }));
      await fs.utimes(recordPath(), new Date(then), new Date(then));
    };
    await age(29);
    await sweepClosed();
    expect(await fs.readFile(recordPath(), "utf-8")).toContain('"two"');
    await age(31);
    await sweepClosed();
    const kept = await fs.readFile(recordPath(), "utf-8");
    expect(kept).not.toContain('"two"');
    expect(JSON.parse(kept).ai).toHaveLength(1);
    await age(366);
    await sweepClosed();
    expect(await exists(recordPath())).toBe(false);
  });

  it("is left alone by the sweep of old sessions", async () => {
    await editAndClose("one two three", "two", "2 and more");
    const old = new Date(Date.now() - 2 * SESSION_MAX_AGE);
    await fs.utimes(path.dirname(recordPath()), old, old);
    const errors = vi.spyOn(console, "error");
    await cleanupSessions();
    expect(errors.mock.calls.flat().join(" ")).not.toContain("closed");
    errors.mockRestore();
    expect(await exists(recordPath())).toBe(true);
  });
});

describe("stamping a whole document as the AI's", () => {
  it("replaces the colours an earlier close remembered", () => {
    const doc = markdownDoc("one two\n\nthree");
    colour(doc, "two");
    stampClaudeAuthorshipWholeDoc(doc);
    expect(aiText(doc)).toEqual(["one two", "three"]);
  });
});
