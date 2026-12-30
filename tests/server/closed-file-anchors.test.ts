/**
 * A comment on a file that is closed and opened again is on its own words, or on
 * none. The rows of an annotation file used to be laid over whatever text the
 * file held by then, at the offsets they were last written with.
 *
 * Driven through the real open, save and close, so the way out to disk and back
 * is in it.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock("../../src/server/file-watcher", async (original) => ({
  ...(await original<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  unwatchFile: vi.fn(),
}));

import { MAX_ANCHOR_TEXT } from "../../src/server/annotations/anchor-text.js";
import { docHash } from "../../src/server/annotations/doc-hash.js";
import { closeStore, getAnnotationsDir } from "../../src/server/annotations/store.js";
import {
  setWriteRetryForTesting,
  withOpenRetry,
} from "../../src/server/annotations/write-retry.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { removeDoc } from "../../src/server/documents/registry-testing.js";
import { clearFileSyncContext, reattachObservers } from "../../src/server/events/queue.js";
import { docIdFromPath, extractText } from "../../src/server/mcp/document-model.js";
import {
  closeDocumentById,
  renameDocument,
  saveDocumentToDisk,
} from "../../src/server/mcp/document-service.js";
import { getBuffer, resetForTesting } from "../../src/server/notifications.js";
import { rangeReader } from "../../src/server/positions.js";
import { saveSession } from "../../src/server/session/manager.js";
import {
  beginStartupRestore,
  endStartupRestore,
  getStartupNotices,
} from "../../src/server/startup-notices.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withBrowser } from "../../src/shared/origins.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import { anchorFlatRange } from "../../src/shared/positions/ydoc.js";
import type { Annotation } from "../../src/shared/types.js";
import { mulberry32 } from "../helpers/prng.js";

let dir: string;
let file: string;
let count = 0;

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tandem-closed-")));
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));
beforeEach(() => {
  file = path.join(dir, `doc-${count++}.md`);
  resetForTesting();
});

const TEXT =
  "# Plan\n\nFirst line here.\n\nThe quick brown fox jumps over it.\n\nLast line there.\n";

const id = () => docIdFromPath(file);
const doc = () => getOrCreateDocument(id());
const records = () => doc().getMap<Annotation>(Y_MAP_ANNOTATIONS);
const envelopePath = (of = file) => path.join(getAnnotationsDir(), `${docHash(of)}.json`);
const envelope = async () => JSON.parse(await fs.readFile(envelopePath(), "utf-8"));

async function open(text?: string): Promise<void> {
  if (text !== undefined) {
    await fs.writeFile(file, text);
    // A later time than any Tandem saw, whatever the file system rounds to.
    const later = new Date(Date.now() + 5000 + count++);
    await fs.utimes(file, later, later);
  }
  await openFromDisk(file);
}

/** As the editor writes one: an anchor, and no copy of the words. */
function annotate(key: string, words: string, extra: Partial<Annotation> = {}): void {
  const from = extractText(doc()).indexOf(words);
  const to = from + words.length;
  expect(from).toBeGreaterThanOrEqual(0);
  const record = {
    id: key,
    author: "user",
    type: "comment",
    audience: "outbound",
    status: "pending",
    content: "mine",
    timestamp: 1,
    rev: 1,
    range: { from, to },
    relRange: anchorFlatRange(doc(), toFlatOffset(from), toFlatOffset(to)),
    ...extra,
  };
  withBrowser(doc(), () => doc().getMap(Y_MAP_ANNOTATIONS).set(key, record));
}

const body = () => doc().getXmlFragment("default");
/** Type `text` as a paragraph of its own before block `at`. */
function typeParagraph(at: number, text: string): void {
  withBrowser(doc(), () => {
    const paragraph = new Y.XmlElement("paragraph");
    body().insert(at, [paragraph]);
    const node = new Y.XmlText();
    paragraph.insert(0, [node]);
    node.insert(0, text);
  });
}
const lineOf = (at: number) => (body().get(at) as Y.XmlElement).get(0) as Y.XmlText;

async function saveAndClose(): Promise<void> {
  await saveDocumentToDisk(id(), "manual");
  await closeDocumentById(id());
}

/** Quit: the session stays, and the store is written, but nothing is closed. */
async function quit(): Promise<void> {
  await saveSession(file, "md", doc());
  await closeStore(docHash(file));
  clearFileSyncContext(id());
  removeDoc(id());
  removeDocument(id());
}

/** The words a record covers now, or how it says that it has none. */
function on(key: string): string {
  const text = extractText(doc());
  const record = records().get(key);
  if (!record) return "(gone)";
  const { kind, annotation } = rangeReader(doc(), text)(record);
  if (kind === "degraded" || kind === "failed") return `(${kind})`;
  return text.slice(annotation.range.from, annotation.range.to);
}

describe("changed by another program while the file was closed", () => {
  it.each([
    ["above", TEXT.replace("First", "Added outside.\n\nFirst"), "brown fox"],
    ["below", TEXT.replace("Last", "Added outside.\n\nLast"), "brown fox"],
    ["earlier in its line", TEXT.replace("The quick", "The very quick"), "brown fox"],
    ["later in its line", TEXT.replace("over it", "over all of it"), "brown fox"],
    ["inside its words", TEXT.replace("brown fox", "brown red fox"), "brown red fox"],
    ["its paragraph moved", TEXT.replace(/(First.*\n\n)(The.*\n\n)/, "$2$1"), "brown fox"],
    ["its words gone", TEXT.replace("brown fox ", ""), "(degraded)"],
    ["its paragraph gone", TEXT.replace(/The quick.*\n\n/, ""), "(degraded)"],
    ["nothing left", "Something else altogether.\n", "(degraded)"],
  ])("%s", async (_name, changed, expected) => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeDocumentById(id());
    await open(changed);
    expect(on("c")).toBe(expected);
    // And it stays so: the place is written back, not found again each time.
    await closeDocumentById(id());
    await open();
    expect(on("c")).toBe(expected);
  });

  it("one of several like lines", async () => {
    const lines = "- same item\n- same item\n- same item\n";
    await open(lines);
    const second = extractText(doc()).indexOf("same item", 1);
    annotate("c", "same item", {
      range: { from: second, to: second + 9 } as Annotation["range"],
      relRange: anchorFlatRange(doc(), toFlatOffset(second), toFlatOffset(second + 9)) ?? undefined,
    });
    await closeDocumentById(id());
    await open(`Added.\n\n${lines}`);
    const text = extractText(doc());
    expect(records().get("c")?.range.from).toBe(
      text.indexOf("same item", text.indexOf("same") + 1),
    );
  });

  it("a highlight, a private note, and a resolved comment alike", async () => {
    await open(TEXT);
    annotate("h", "First line", { type: "highlight", audience: "private" } as Partial<Annotation>);
    annotate("n", "quick", { type: "note", audience: "private" } as Partial<Annotation>);
    annotate("r", "Last line", { status: "accepted" });
    await closeDocumentById(id());
    await open(`Added.\n\n${TEXT}`);
    expect([on("h"), on("n"), on("r")]).toEqual(["First line", "quick", "Last line"]);
    expect(records().get("n")).toMatchObject({ type: "note", audience: "private" });
  });

  it("says so when it took the words of a comment, and not otherwise", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    annotate("d", "First line");
    await closeDocumentById(id());
    resetForTesting();
    await open(TEXT.replace("Last", "Very last"));
    expect(getBuffer()).toEqual([]);
    await closeDocumentById(id());
    await open(TEXT.replace("brown fox ", ""));
    expect(getBuffer().map((n) => n.message)).toEqual([
      expect.stringContaining("1 annotation was on text that changed in doc-"),
    ]);
  });

  it("an own comment whose words went and came back has no copy of them left", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeDocumentById(id());
    await open(TEXT.replace("quick brown fox jumps", "slow red hen walks"));
    expect(on("c")).toBe("(degraded)");
    expect(records().get("c")?.textSnapshot).toBe("brown fox");
    await closeDocumentById(id());
    await open(TEXT);
    expect(on("c")).toBe("brown fox");
    // A copy would let a rewrite Claude offers in the thread replace the comment's text.
    expect(records().get("c")).not.toHaveProperty("textSnapshot");
  });

  it("the file was renamed too", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    typeParagraph(1, "Typed.");
    await saveAndClose();
    const moved = path.join(dir, `renamed-${count}.md`);
    await fs.rename(file, moved);
    file = moved;
    await open();
    expect(on("c")).toBe("brown fox");
  });

  it("after a quit, by the session where that is newer than the annotation file", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeStore(docHash(file));
    typeParagraph(1, "Typed, then saved.");
    lineOf(3).insert(4, "very ");
    await saveDocumentToDisk(id(), "manual");
    const saved = await fs.readFile(file, "utf-8");
    await quit();
    await open(`Added outside.\n\n${saved}`);
    expect(on("c")).toBe("brown fox");
  });
});

it("the words kept for a comment on two paragraphs say that their line end was a block's", async () => {
  await open("First.\n\nOne here.\n\nTwo here.\n\nLast.\n");
  annotate("c", "One here.\nTwo here.");
  await closeDocumentById(id());
  await open("First.\n\nLast.\n");
  // Not a paragraph end, which is no longer known: putting the words back is refused.
  expect(records().get("c")).toMatchObject({
    textSnapshot: "One here.\nTwo here.",
    textSnapshotBreaks: [{ at: 9, kind: "block-opaque" }],
  });
});

describe("edited in Tandem, then closed", () => {
  it.each<[string, () => void, string]>([
    ["above", () => typeParagraph(1, "Typed."), "brown fox"],
    ["earlier in its line", () => lineOf(2).insert(0, "Now "), "brown fox"],
    ["inside its words", () => lineOf(2).insert(16, "red "), "brown red fox"],
  ])("%s", async (_name, edit, expected) => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeStore(docHash(file)); // written before the typing, as in use
    withBrowser(doc(), edit);
    await saveAndClose();
    await open();
    expect(on("c")).toBe(expected);
  });

  it("without saving: the edits go, the comment stays on its words", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeStore(docHash(file));
    typeParagraph(1, "Never saved.");
    annotate("d", "Last line");
    await closeDocumentById(id());
    await fs.writeFile(file, TEXT);
    await open();
    expect([on("c"), on("d")]).toEqual(["brown fox", "Last line"]);
  });

  it("a comment with no anchor at an end keeps its place", async () => {
    await open(TEXT);
    annotate("c", "brown fox", { relRange: undefined });
    await saveAndClose();
    const stored = await envelope();
    expect(stored.anchors.places).toEqual([]);
    await open(`Added.\n\n${TEXT}`);
    // Nothing recorded what it was on, so it stays at the offsets it came with.
    expect(records().get("c")?.range).toEqual(stored.annotations[0].range);
  });

  it("on a line, with a like line typed above it", async () => {
    await open("# Plan\n\nsame item\n\nEnd.\n");
    annotate("c", "same item");
    await closeStore(docHash(file));
    typeParagraph(1, "same item");
    await saveAndClose();
    await open();
    expect(records().get("c")?.range.from).toBe(extractText(doc()).lastIndexOf("same item"));
  });

  it("the same, after a quit and a change by another program", async () => {
    await open("# Plan\n\nsame item\n\nEnd.\n");
    annotate("c", "same item");
    await closeStore(docHash(file));
    typeParagraph(1, "same item");
    await saveDocumentToDisk(id(), "manual");
    const saved = await fs.readFile(file, "utf-8");
    await quit();
    await open(`Added.\n\n${saved}`);
    expect(records().get("c")?.range.from).toBe(extractText(doc()).lastIndexOf("same item"));
  });
});

/** Accept on a suggestion that jumped to a copy would rewrite a sentence nobody commented on. */
describe("a comment whose words were deleted beside a copy of them", () => {
  const COPIES = "# Plan\n\nFix this. Fix this. End.\n";
  const words = { author: "claude", textSnapshot: "Fix this." } as const;
  const deleteFirst = async () => {
    await open(COPIES);
    annotate("c", "Fix this.", words);
    await closeStore(docHash(file));
    withBrowser(doc(), () => lineOf(1).delete(0, "Fix this. ".length));
    expect(on("c")).toBe("(degraded)");
    await saveDocumentToDisk(id(), "manual");
    return fs.readFile(file, "utf-8");
  };

  it("closed, and opened again", async () => {
    await deleteFirst();
    await closeDocumentById(id());
    await open();
    expect(on("c")).toBe("(degraded)");
  });

  it("closed, and changed by another program", async () => {
    const saved = await deleteFirst();
    await closeDocumentById(id());
    await open(`Added.\n\n${saved}`);
    expect(on("c")).toBe("(degraded)");
  });

  it("after a quit, with its anchor kept for undo", async () => {
    await deleteFirst();
    await quit();
    await open();
    expect(on("c")).toBe("(degraded)");
    expect(records().get("c")).toHaveProperty("relRange");
  });

  it("after a quit, and changed by another program", async () => {
    const saved = await deleteFirst();
    await quit();
    await open(`Added.\n\n${saved}`);
    expect(on("c")).toBe("(degraded)");
  });

  it("renamed while it is open", async () => {
    await deleteFirst();
    const name = `renamed-open-${count++}.md`;
    // The open document keeps its id.
    expect((await renameDocument(id(), name)).status).toBe("renamed");
    expect(on("c")).toBe("(degraded)");
  });

  it("while it is open, by a reload", async () => {
    const saved = await deleteFirst();
    await openFromDisk(file, { force: true });
    expect(on("c")).toBe("(degraded)");
    await fs.writeFile(file, `Added.\n\n${saved}`);
    await openFromDisk(file, { force: true });
    expect(on("c")).toBe("(degraded)");
  });

  it("its whole line, in a list of like lines", async () => {
    await open("- Fix this.\n- Fix this.\n- Third.\n");
    annotate("c", "Fix this.", words);
    await closeStore(docHash(file));
    withBrowser(doc(), () => (body().get(0) as Y.XmlElement).delete(0, 1));
    await saveDocumentToDisk(id(), "manual");
    const saved = await fs.readFile(file, "utf-8");
    await closeDocumentById(id());
    await open(`Added.\n\n${saved}`);
    expect(on("c")).toBe("(degraded)");
  });
});

describe("the annotation file is not made worse", () => {
  it("a field of a later version stays", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeDocumentById(id());
    const stored = await envelope();
    stored.annotations[0].severity = "high";
    removeDocument(id());
    await fs.writeFile(envelopePath(), JSON.stringify(stored));
    await open(`Added.\n\n${TEXT}`);
    await closeDocumentById(id());
    expect((await envelope()).annotations[0]).toHaveProperty("severity", "high");
    await open();
    expect(on("c")).toBe("brown fox");
  });
});

describe("an annotation file that can't be used", () => {
  const busy = () => Object.assign(new Error("EBUSY"), { code: "EBUSY" });

  /** Run `during` while `call` on the annotation file fails, and expect it untouched. */
  async function failing(
    call: "readFile" | "rename" | "copyFile",
    during: () => Promise<void>,
  ): Promise<void> {
    const target = envelopePath();
    const before = await fs.readFile(target, "utf-8");
    const real = fs[call] as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, call).mockImplementation((async (...args: unknown[]) => {
      if (args[0] === target) throw busy();
      return real(...args);
    }) as never);
    try {
      await during();
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(target, "utf-8")).toBe(before);
  }
  const unreadable = (during: () => Promise<void>) => failing("readFile", during);
  const warnings = () =>
    getBuffer().filter((n) => n.message.includes("couldn't load the saved comments"));

  /** A document with a saved comment `c`, closed. */
  async function savedOnce(): Promise<void> {
    await open(TEXT);
    annotate("c", "brown fox");
    await saveAndClose();
    removeDocument(id());
  }

  it("keeps its comments when one is added, and gives them back at the next open", async () => {
    await savedOnce();
    await unreadable(async () => {
      await open();
      expect(warnings()).toHaveLength(1);
      annotate("new", "First line");
      await closeStore(docHash(file));
      // The observers move to the document the editor's connection brings.
      const swapped = new Y.Doc();
      Y.applyUpdate(swapped, Y.encodeStateAsUpdate(doc()));
      reattachObservers(id(), swapped);
      withBrowser(swapped, () => swapped.getMap(Y_MAP_ANNOTATIONS).delete("new"));
      await closeStore(docHash(file));
      await saveAndClose();
    });
    removeDocument(id());
    await open();
    expect(on("c")).toBe("brown fox");
    expect(warnings()).toHaveLength(1);
    annotate("new", "First line");
    await closeStore(docHash(file));
    expect((await envelope()).annotations).toHaveLength(2);
  });

  it("is not replaced by the comments a new document starts with", async () => {
    file = path.join(dir, `tutorial-${count++}`, "sample", "welcome.md");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await open(await fs.readFile("sample/welcome.md", "utf-8"));
    annotate("c", "Tandem", { type: "note", audience: "private" });
    await closeDocumentById(id());
    removeDocument(id());
    await unreadable(async () => {
      await open();
      expect(records().size).toBeGreaterThan(0);
      expect(records().has("c")).toBe(false);
      await closeDocumentById(id());
    });
  });

  it("nor by the comments of a session that is older than it", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    await quit();
    const stored = await envelope();
    stored.annotations.push({ ...stored.annotations[0], id: "newer" });
    await fs.writeFile(envelopePath(), JSON.stringify(stored));
    await unreadable(async () => {
      await open();
      expect([...records().keys()]).toEqual(["c"]);
      await closeStore(docHash(file));
    });
  });

  it("is laid out by the text kept with it when a reload reads it after all", async () => {
    await savedOnce();
    await unreadable(() => open(`Added outside.\n\n${TEXT}`));
    annotate("new", "First line");
    await openFromDisk(file, { force: true });
    expect(on("c")).toBe("brown fox");
    expect(on("new")).toBe("First line");
    await closeStore(docHash(file));
    expect((await envelope()).annotations).toHaveLength(2);
    // From here it is a document like any other.
    expect(await renameDocument(id(), `renamed-${count++}.md`)).toMatchObject({
      status: "renamed",
    });
  });

  it("is told of to a window that connects after Tandem started", async () => {
    await savedOnce();
    beginStartupRestore();
    try {
      await unreadable(() => open());
    } finally {
      endStartupRestore();
    }
    expect(getStartupNotices()).toEqual(warnings());
    await closeDocumentById(id());
    expect(getStartupNotices()).toEqual([]);
  });

  it("does not hold up the start for every document of a folder nobody may read", async () => {
    const sleep = vi.fn((ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      return Promise.resolve();
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    setWriteRetryForTesting({ enabled: true, sleep });
    const held = () => withOpenRetry(() => Promise.reject(busy())).catch(() => {});
    beginStartupRestore();
    try {
      for (let tab = 0; tab < 10; tab++) await held();
      expect(sleep).toHaveBeenCalledTimes(3);
      endStartupRestore();
      await held();
      expect(sleep).toHaveBeenCalledTimes(6);
    } finally {
      endStartupRestore();
      setWriteRetryForTesting(undefined);
      vi.useRealTimers();
    }
  });

  it("still gets its wait at the start after many slow reads that worked", async () => {
    const sleep = vi.fn(async () => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    setWriteRetryForTesting({ enabled: true, sleep });
    beginStartupRestore();
    try {
      await withOpenRetry(async () => vi.setSystemTime(Date.now() + 60_000));
      await withOpenRetry(async () => {
        if (sleep.mock.calls.length === 0) throw busy();
      });
      expect(sleep).toHaveBeenCalledTimes(1);
    } finally {
      endStartupRestore();
      setWriteRetryForTesting(undefined);
      vi.useRealTimers();
    }
  });

  it("holds up only the first open of other documents when it can never be read", async () => {
    await savedOnce();
    const sleep = vi.fn(async () => {});
    setWriteRetryForTesting({ enabled: true, sleep });
    try {
      await unreadable(async () => {
        for (let i = 0; i < 3; i++) {
          const other = path.join(path.dirname(file), `other-${count++}.md`);
          await fs.writeFile(other, `Another one, ${i}.\n`);
          await closeDocumentById((await openFromDisk(other)).documentId);
        }
      });
    } finally {
      setWriteRetryForTesting(undefined);
    }
    expect(sleep).toHaveBeenCalledTimes(3); // one wait, in its three parts
  });

  it("is waited for when it is only held for a moment", async () => {
    await savedOnce();
    const sleep = vi.fn(async () => {});
    setWriteRetryForTesting({ enabled: true, sleep });
    const target = envelopePath();
    const read = fs.readFile as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
      if (args[0] === target && sleep.mock.calls.length === 0) throw busy();
      return read(...args);
    }) as never);
    try {
      await open();
    } finally {
      spy.mockRestore();
      setWriteRetryForTesting(undefined);
    }
    expect(sleep).toHaveBeenCalled();
    expect(on("c")).toBe("brown fox");
    expect(warnings()).toHaveLength(0);
  });

  it("keeps the document from being renamed until it has been read", async () => {
    await savedOnce();
    const renamed = `renamed-${count++}.md`;
    await unreadable(async () => {
      await open();
      expect(await renameDocument(id(), renamed)).toMatchObject({
        status: "error",
        errorCode: "COMMENTS_UNREAD",
      });
      await fs.access(file);
      await closeDocumentById(id());
    });
    removeDocument(id());
    await open();
    expect(await renameDocument(id(), renamed)).toMatchObject({ status: "renamed" });
    file = path.join(dir, renamed);
    expect((await envelope()).annotations).toHaveLength(1);
  });

  it.each<[string, "rename" | "copyFile", () => Promise<string>]>([
    ["a damaged one", "rename", async () => "{ not json"],
    [
      "one of a later version",
      "rename",
      async () => JSON.stringify({ ...(await envelope()), schemaVersion: 99 }),
    ],
    [
      "one with a comment this version can't read",
      "copyFile",
      async () => {
        // As a version before 1.5.1 wrote it, whose copy is of the file itself.
        const { anchors: _, ...stored } = await envelope();
        stored.annotations.push({ ...stored.annotations[0], id: "later", type: "hologram" });
        return JSON.stringify(stored);
      },
    ],
  ])("%s stays when it can't be set aside", async (_name, call, contents) => {
    await savedOnce();
    await fs.writeFile(envelopePath(), await contents());
    await failing(call, async () => {
      await open();
      expect(warnings()).toHaveLength(1);
      annotate("new", "First line");
      await closeDocumentById(id());
    });
  });
});

describe("the text kept in the annotation file", () => {
  it("is the last thing in it, with a place for each comment", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeDocumentById(id());
    const stored = await envelope();
    expect(Object.keys(stored).at(-1)).toBe("anchors");
    const at = stored.anchors.text.indexOf("brown fox");
    expect(stored.anchors.places).toEqual([["c", at, at + 9]]);
  });

  it("is not there for a file without comments, nor for one too long", async () => {
    await open(TEXT);
    await closeDocumentById(id());
    await expect(fs.access(envelopePath())).rejects.toThrow();

    file = path.join(dir, `long-${count++}.md`);
    await open(`${"word ".repeat(MAX_ANCHOR_TEXT / 5)}\n\nEnd.\n`);
    annotate("c", "End.");
    await closeDocumentById(id());
    const stored = await envelope();
    expect(stored.annotations).toHaveLength(1);
    expect(stored).not.toHaveProperty("anchors");
  });

  it("goes with the last comment (docs/data-locations.md says so)", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeDocumentById(id());
    expect((await envelope()).anchors.text).toContain("brown fox");
    await open();
    withBrowser(doc(), () => records().delete("c"));
    await closeDocumentById(id());
    expect(await fs.readFile(envelopePath(), "utf-8")).not.toContain("brown fox");
  });

  it.each<[string, (stored: { anchors: unknown }) => void]>([
    ["missing, as before 1.5.1", (stored) => delete (stored as { anchors?: unknown }).anchors],
    ["not an object", (stored) => (stored.anchors = "x")],
    ["places of the wrong shape", (stored) => (stored.anchors = { text: TEXT, places: 7 })],
  ])("%s: the comments still load, at their stored offsets", async (_name, damage) => {
    await open(TEXT);
    annotate("c", "brown fox");
    await closeDocumentById(id());
    const stored = await envelope();
    damage(stored);
    await fs.writeFile(envelopePath(), JSON.stringify(stored));
    await open();
    expect(on("c")).toBe("brown fox");
  });

  it("one damaged place costs that comment only", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    annotate("__proto__", "First line");
    await closeDocumentById(id());
    const stored = await envelope();
    stored.anchors.places.push(null, ["x"], ["c", 5, 2], ["c", 0, 1e9], [7, 1, 2], ["c", -1, 3]);
    await fs.writeFile(envelopePath(), JSON.stringify(stored));
    await open(`Added.\n\n${TEXT}`);
    expect([on("c"), on("__proto__")]).toEqual(["brown fox", "First line"]);
  });

  it("a damaged comment does not stop the file being written", async () => {
    await open(TEXT);
    annotate("c", "brown fox");
    annotate("bad", "First line", { relRange: { fromRel: 1, toRel: null } } as never);
    await closeDocumentById(id());
    const stored = await envelope();
    expect(stored.anchors.places.map(([key]: [string]) => key)).toContain("c");
    await open(`Added.\n\n${TEXT}`);
    expect(on("c")).toBe("brown fox");
  });
});

/**
 * The class of the bug: whatever is done to a text, open or closed, a comment is
 * never on other words. Each word here is there once, so its own is known.
 */
describe("random edits", () => {
  const WORDS = Array.from({ length: 60 }, (_, i) => `w${i}x`);

  function changed(text: string, random: () => number, tag: string): string {
    const lines = text.trimEnd().split("\n\n");
    const pick = (n: number) => Math.floor(random() * n);
    for (let i = 0; i < 1 + pick(4); i++) {
      const at = pick(lines.length);
      const words = (lines[at] ?? "").split(" ");
      const op = pick(5);
      if (op === 0) lines.splice(at, 0, `new ${tag}${i} line`);
      else if (op === 1 && lines.length > 3) lines.splice(at, 1);
      else if (op === 2) words.splice(pick(words.length), 0, `more${tag}${i}`);
      else if (op === 3 && words.length > 1) words.splice(pick(words.length), 1);
      else if (op === 4) lines.push(...lines.splice(at, 1));
      if (op === 2 || op === 3) lines[at] = words.join(" ");
    }
    return `${lines.join("\n\n")}\n`;
  }

  it.each(Array.from({ length: 25 }, (_, seed) => seed))("seed %i", async (seed) => {
    const random = mulberry32(seed);
    let text = "";
    for (let i = 0; i < WORDS.length; i += 6) text += `${WORDS.slice(i, i + 6).join(" ")}\n\n`;
    await open(text);
    const marked = WORDS.filter(() => random() < 0.3);
    for (const word of marked) annotate(word, word);
    for (let round = 0; round < 4; round++) {
      if (random() < 0.5) {
        typeParagraph(0, `typed ${round}`);
        const line = lineOf(1 + Math.floor(random() * (body().length - 1)));
        withBrowser(doc(), () => line.insert(0, `in${round} `));
      }
      await saveDocumentToDisk(id(), "manual");
      const saved = await fs.readFile(file, "utf-8");
      if (random() < 0.5) await closeDocumentById(id());
      else await quit();
      await open(changed(saved, random, `r${round}`));
      for (const word of marked) expect([word, "(degraded)"]).toContain(on(word));
      // One whose line was left alone is still on it.
      const kept = marked.filter((word) => on(word) === word);
      expect(kept.length).toBeGreaterThan(0);
    }
    await closeDocumentById(id());
  });

  // With the same few words everywhere the text cannot say which is which, but the
  // editor knows, and it is asked right before each close.
  it.each(Array.from({ length: 25 }, (_, seed) => seed))("like words, seed %i", async (seed) => {
    const random = mulberry32(1000 + seed);
    const pick = (n: number) => Math.floor(random() * n);
    const words = () => Array.from({ length: 6 }, () => ["fix", "this", "now"][pick(3)]).join(" ");
    await open(`${Array.from({ length: 8 }, words).join("\n\n")}\n`);
    const starts = [...extractText(doc()).matchAll(/\w+/g)];
    starts.forEach((match, i) => {
      const [from, to] = [match.index, match.index + match[0].length].map(toFlatOffset);
      if (from === undefined || to === undefined || random() < 0.6) return;
      annotate(`c${i}`, match[0], {
        range: { from, to },
        relRange: anchorFlatRange(doc(), from, to) ?? undefined,
        ...(random() < 0.5 ? { author: "claude", textSnapshot: match[0] } : {}),
      });
    });
    const place = (key: string) => {
      const record = records().get(key) as Annotation;
      const read = rangeReader(doc(), extractText(doc()));
      const { kind, annotation } = read({ ...record, textSnapshot: undefined });
      const { from, to } = annotation.range;
      return kind === "degraded" || on(key) === "(degraded)" || from === to ? null : [from, to];
    };
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 3; i++) {
        const line = lineOf(pick(body().length));
        const at = pick(line.length);
        if (random() < 0.5)
          withBrowser(doc(), () => line.delete(at, Math.min(9, line.length - at)));
        else withBrowser(doc(), () => line.insert(at, "fix "));
        if (line.length === 0) line.insert(0, "now");
      }
      if (random() < 0.5) typeParagraph(pick(3), words());
      const before = new Map([...records().keys()].map((key) => [key, place(key)]));
      await saveDocumentToDisk(id(), "manual");
      const saved = await fs.readFile(file, "utf-8");
      if (random() < 0.5) await closeDocumentById(id());
      else await quit();
      const outside = random() < 0.5 ? `Outside ${round}.\n\n` : "";
      await open(outside ? `${outside}${saved}` : undefined);
      const shift = outside.length === 0 ? 0 : outside.length - 1;
      const after = new Map([...before.keys()].map((key) => [key, place(key)]));
      for (const [key, was] of before) {
        const now = after.get(key);
        if (now) expect(now).toEqual(was?.map((n) => n + shift));
      }
      const count = (map: Map<string, unknown>) => [...map.values()].filter(Boolean).length;
      expect(count(after)).toBe(count(before));
    }
    await closeDocumentById(id());
  });
});
