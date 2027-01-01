/**
 * The source view of a `.pmd` (`documents/pmd-source.ts`), through the real
 * open, save and workers: what it shows, what an apply does, and that one it
 * refuses changes nothing.
 */
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-pmd-src-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});

// The real watcher would leave fs handles open across the suite.
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
}));

import { isDirty } from "../../src/server/documents/dirty.js";
import { DocumentChangedError } from "../../src/server/documents/markdown-source.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import {
  applyPmdSource,
  checkPmdSource,
  readPmdSource,
} from "../../src/server/documents/pmd-source.js";
import { getOpenDocs, type OpenDoc } from "../../src/server/documents/registry.js";
import { acquireReloadGuard, releaseReloadGuard } from "../../src/server/documents/watcher.js";
import * as docBackup from "../../src/server/file-io/doc-backup.js";
import { docBackupSnapshotPath, listDocBackups } from "../../src/server/file-io/doc-backup.js";
import * as fileIo from "../../src/server/file-io/index.js";
import * as mdParse from "../../src/server/file-io/md-parse.js";
import { shutdownPmdPages } from "../../src/server/file-io/pmd-pages.js";
import { saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { resetForTesting, subscribe } from "../../src/server/notifications.js";
import { resolveAppDataDir } from "../../src/server/platform.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import {
  Y_MAP_ANNOTATIONS,
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
} from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/pmd");
const BODY = "# Title\n\nFirst _old_ words.\n\n::: note\nIn a box.\n:::\n\nLast.";
const pmd = (body: string, rest = "") =>
  `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${rest}%PMD:end\n`;
const FILE = pmd(BODY, "%PMD:style\np { color: #333333 }\n");

let dir: string;
beforeEach(async () => {
  clearOpenDocs();
  resetForTesting();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pmd-src-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  clearOpenDocs();
  await fs.rm(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await shutdownPmdPages();
  await teardownFileAppDataDir();
});

async function open(text = FILE, name = "a.pmd") {
  const file = path.join(dir, name);
  await fs.writeFile(file, text, "utf-8");
  const { documentId: id } = await openFromDisk(file);
  const doc = getOrCreateDocument(id);
  const entry = getOpenDocs().get(id) as OpenDoc;
  return {
    id,
    doc,
    entry,
    file,
    type: (at: number, words: string) =>
      withBrowser(doc, () => {
        const block = doc.getXmlFragment("default").get(at) as Y.XmlElement;
        (block.get(0) as Y.XmlText).insert(0, words);
      }),
    save: () => saveDocumentToDisk(id, "manual"),
    onDisk: () => fs.readFile(file, "utf-8"),
  };
}

const blocks = (doc: Y.Doc) => doc.getXmlFragment("default").toString();

describe("readPmdSource", () => {
  it("shows the body as it is in the file, and nothing else of it", async () => {
    const { entry } = await open();
    expect((await readPmdSource(entry)).markdown).toBe(BODY);
  });

  it("shows unsaved edits, and only their block spelled Tandem's way", async () => {
    const { entry, type } = await open();
    type(1, "My ");
    const { markdown } = await readPmdSource(entry);
    expect(markdown).toBe(BODY.replace("First _old_", "My First *old*"));
  });

  it("has nothing to show while the keep-or-reload question is open", async () => {
    const { entry, doc } = await open();
    withInternal(doc, () =>
      doc
        .getMap(Y_MAP_DOCUMENT_META)
        .set(Y_MAP_EXTERNAL_CONFLICT, { kind: "external-edit", diskChanged: true, detectedAt: 1 }),
    );
    await expect(readPmdSource(entry)).rejects.toMatchObject({ label: "EXTERNAL_CONFLICT" });
  });

  it("says so when the file is gone", async () => {
    const { entry, file } = await open();
    await fs.rm(file);
    await expect(readPmdSource(entry)).rejects.toMatchObject({ label: "FILE_GONE" });
  });
});

describe("applyPmdSource", () => {
  it("puts the text in the document and leaves the file for Save", async () => {
    const d = await open();
    const { markdown, revision } = await readPmdSource(d.entry);
    const edited = markdown.replace(
      "Last.",
      "Last.\n\n:: page-break\n\n::: note\n\nNew box.\n\n:::",
    );
    const after = await applyPmdSource(d.entry, edited, revision);

    expect(after.markdown).toBe(edited);
    expect(await d.onDisk()).toBe(FILE);
    expect(isDirty(d.id)).toBe(true);
    // The revision answered is the one the next read gives.
    expect(await readPmdSource(d.entry)).toEqual(after);

    expect((await d.save()).status).toBe("saved");
    expect(await d.onDisk()).toBe(FILE.replace(BODY, edited));
    expect(await readPmdSource(d.entry)).toEqual(after);
  });

  it("changes nothing when the document changed meanwhile", async () => {
    const d = await open();
    const { revision } = await readPmdSource(d.entry);
    d.type(5, "Claude: ");
    const before = blocks(d.doc);
    const err = await applyPmdSource(d.entry, "All new.", revision).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DocumentChangedError);
    expect(blocks(d.doc)).toBe(before);
  });

  it("keeps an edit that arrives while the text is being prepared", async () => {
    const d = await open();
    const { revision } = await readPmdSource(d.entry);
    const real = mdParse.savePmdInWorker;
    let calls = 0;
    vi.spyOn(mdParse, "savePmdInWorker").mockImplementation((...args) => {
      // The second merge is the dry run: the last await before the swap.
      if (++calls === 2) d.type(5, "Late: ");
      return real(...args);
    });
    await expect(applyPmdSource(d.entry, "All new.", revision)).rejects.toBeInstanceOf(
      DocumentChangedError,
    );
    expect(blocks(d.doc)).toContain("Late: Last.");
  });

  it("keeps no copy for an apply it refuses, and says why in this view's words", async () => {
    const d = await open();
    d.type(1, "Typed: ");
    const { revision } = await readPmdSource(d.entry);
    expect(acquireReloadGuard(d.id)).toBe(true);
    try {
      await expect(applyPmdSource(d.entry, "All new.", revision)).rejects.toMatchObject({
        label: "BUSY",
        message: expect.stringContaining("Nothing was applied"),
      });
    } finally {
      releaseReloadGuard(d.id);
    }
    expect(await listDocBackups(d.file, resolveAppDataDir())).toEqual([]);
  });

  it("refuses a line that would end the body", async () => {
    const d = await open();
    const { revision } = await readPmdSource(d.entry);
    const before = blocks(d.doc);
    await expect(applyPmdSource(d.entry, "Text.\n\n%PMD:end", revision)).rejects.toMatchObject({
      label: "RESERVED_LINE",
    });
    expect(blocks(d.doc)).toBe(before);
    expect(isDirty(d.id)).toBe(false);
  });

  it("keeps the unsaved edits it replaces as a whole file, which restores", async () => {
    const d = await open();
    d.type(1, "Typed: ");
    const { revision } = await readPmdSource(d.entry);
    await applyPmdSource(d.entry, "All new.", revision);
    const kept = (await listDocBackups(d.file, resolveAppDataDir())).filter(
      (b) => b.kind === "unsaved",
    );
    expect(kept).toHaveLength(1);
    const text = await fs.readFile(
      docBackupSnapshotPath(d.file, resolveAppDataDir(), kept[0].name) as string,
      "utf-8",
    );
    expect(text).toBe(FILE.replace("First _old_", "Typed: First *old*"));
  });

  it("going back and forth keeps the copy from before the first change", async () => {
    const d = await open();
    d.type(1, "Typed: ");
    let now = await readPmdSource(d.entry);
    for (let i = 0; i < 5; i++) now = await applyPmdSource(d.entry, `New ${i}.`, now.revision);
    const names = (await listDocBackups(d.file, resolveAppDataDir())).map((b) => b.name);
    expect(names).toHaveLength(1);
    // An edit made elsewhere since is one that only the document holds.
    d.type(0, "More: ");
    now = await readPmdSource(d.entry);
    await applyPmdSource(d.entry, "Last.", now.revision);
    expect(await listDocBackups(d.file, resolveAppDataDir())).toHaveLength(2);
  });

  it("says so when no copy could be kept, and still applies", async () => {
    const d = await open();
    vi.spyOn(docBackup, "snapshotUnsavedEdits").mockResolvedValue({ outcome: "failed" });
    d.type(1, "Typed: ");
    const { revision } = await readPmdSource(d.entry);
    const told: string[] = [];
    const stop = subscribe((n) => told.push(n.message));
    await applyPmdSource(d.entry, "All new.", revision);
    stop();
    expect(told).toEqual([expect.stringMatching(/^a\.pmd: Tandem couldn't keep a copy/)]);
    expect(blocks(d.doc)).toContain("All new.");
  });

  it("keeps no backup of a document with nothing unsaved", async () => {
    const d = await open();
    const { revision } = await readPmdSource(d.entry);
    await applyPmdSource(d.entry, "All new.", revision);
    expect(await listDocBackups(d.file, resolveAppDataDir())).toEqual([]);
  });

  it("brings back the answer of a field typed back after a save took it out", async () => {
    const d = await open(pmd("Name: :field{name=who}", "%PMD:form\nwho: Ann\n"));
    const first = await readPmdSource(d.entry);
    const without = await applyPmdSource(d.entry, "No field.", first.revision);
    await d.save();
    expect(await d.onDisk()).not.toContain("Ann");
    await applyPmdSource(d.entry, first.markdown, without.revision);
    await d.save();
    expect(await d.onDisk()).toContain("who: Ann");
  });

  it("keeps an answer that a save took out while the text was applied", async () => {
    const d = await open(pmd("Name: :field{name=who}", "%PMD:form\nwho: Ann\n"));
    const first = await readPmdSource(d.entry);
    await applyPmdSource(d.entry, "No field.", first.revision);
    const real = fileIo.atomicWrite;
    vi.spyOn(fileIo, "atomicWrite").mockImplementationOnce(async (...args) => {
      const { revision } = await readPmdSource(d.entry);
      await applyPmdSource(d.entry, "Still no field.", revision);
      return real(...args);
    });
    await d.save();
    expect(await d.onDisk()).not.toContain("Ann");
    const now = await readPmdSource(d.entry);
    await applyPmdSource(d.entry, first.markdown, now.revision);
    await d.save();
    expect(await d.onDisk()).toContain("who: Ann");
  });

  it("keeps a comment on its words", async () => {
    const d = await open();
    const { markdown, revision } = await readPmdSource(d.entry);
    const { anchoredRange } = await import("../../src/server/positions.js");
    const { extractText } = await import("../../src/server/mcp/document-model.js");
    const at = extractText(d.doc).indexOf("Last");
    const placed = anchoredRange(d.doc, at as never, (at + 4) as never);
    if (!placed.ok) throw new Error("no range");
    withInternal(d.doc, () =>
      d.doc.getMap(Y_MAP_ANNOTATIONS).set("c1", {
        id: "c1",
        author: "user",
        type: "comment",
        content: "x",
        status: "pending",
        timestamp: 1,
        range: placed.range,
        relRange: placed.relRange,
        textSnapshot: "Last",
      }),
    );
    await applyPmdSource(d.entry, `New first line.\n\n${markdown}`, revision);
    const moved = d.doc.getMap(Y_MAP_ANNOTATIONS).get("c1") as { range: { from: number } };
    expect(moved.range.from).toBe(extractText(d.doc).indexOf("Last"));
  });
});

describe("checkPmdSource", () => {
  it("has nothing to say of a document with pages", async () => {
    const { entry } = await open(await fs.readFile(path.join(FIXTURES, "form.pmd"), "utf-8"));
    expect(await checkPmdSource(entry, (await readPmdSource(entry)).markdown)).toEqual({
      problems: [],
      carriesFonts: true,
    });
  });

  it("names the first problem with its line in the text", async () => {
    const { entry } = await open(await fs.readFile(path.join(FIXTURES, "report.pmd"), "utf-8"));
    const { markdown } = await readPmdSource(entry);
    const { problems } = await checkPmdSource(entry, `${markdown}\n\n::: note\nNever closed.`);
    expect(problems[0]).toMatchObject({ line: markdown.split("\n").length + 2 });
  });

  it.each([
    ["a box never closed", "One.\n\n::: note\nIn.", "unclosed-directive"],
    ["a closing line of no box", "One.\n\n:::\n\nLast.", "bad-directive"],
    ["a code block never closed", "One.\n\n```\nx", "unclosed-fence"],
  ])("says that an apply corrects %s, and it does", async (_what, text, code) => {
    const { entry } = await open(await fs.readFile(path.join(FIXTURES, "form.pmd"), "utf-8"));
    expect(await checkPmdSource(entry, text)).toMatchObject({
      problems: [{ code, line: 3 }],
      mended: true,
    });
    const { revision } = await readPmdSource(entry);
    const { markdown } = await applyPmdSource(entry, text, revision);
    expect((await checkPmdSource(entry, markdown)).problems).toEqual([]);
  });

  it("says nothing of the file's comments, which a save moves with their text", async () => {
    const { entry } = await open(await fs.readFile(path.join(FIXTURES, "report.pmd"), "utf-8"));
    const { markdown } = await readPmdSource(entry);
    const text = `A new first paragraph.\n\n${markdown}`;
    expect((await checkPmdSource(entry, text)).problems).toEqual([]);
  });

  it("runs no save for a problem that an apply can't correct, or for a caller who left", async () => {
    const save = vi.spyOn(mdParse, "savePmdInWorker");
    const { entry } = await open(await fs.readFile(path.join(FIXTURES, "form.pmd"), "utf-8"));
    await checkPmdSource(entry, "<b>x</b>");
    await checkPmdSource(entry, "::: note\nIn.", () => true);
    expect(save).not.toHaveBeenCalled();
    await checkPmdSource(entry, "::: note\nIn.");
    expect(save).toHaveBeenCalledOnce();
  });

  it("does not say so of a problem that stays", async () => {
    const { entry } = await open(await fs.readFile(path.join(FIXTURES, "form.pmd"), "utf-8"));
    const check = await checkPmdSource(entry, "| a |\n|---|\n| b | c |");
    expect(check).toMatchObject({ problems: [{ code: "bad-table" }] });
    expect(check.mended).toBeUndefined();
  });

  it("does not say so when something else would still stop the pages", async () => {
    const { entry } = await open(await fs.readFile(path.join(FIXTURES, "form.pmd"), "utf-8"));
    const check = await checkPmdSource(entry, "| a |\n|---|\n| b | c |\n\n::: note\nIn.");
    expect(check.problems.length).toBeGreaterThan(0);
    expect(check.mended).toBeUndefined();
    const boxFirst = await checkPmdSource(entry, "::: note\nIn.\n\n| a |\n|---|\n| b | c |");
    expect(boxFirst.problems[0].code).toBe("unclosed-directive");
    expect(boxFirst.mended).toBeUndefined();
  });

  it("says nothing of an answer whose field the text leaves out: a save takes it out", async () => {
    const { entry } = await open(await fs.readFile(path.join(FIXTURES, "form.pmd"), "utf-8"));
    expect((await checkPmdSource(entry, "No fields now.")).problems).toEqual([]);
  });

  it("names a line only the file's own sections may have", async () => {
    const { entry } = await open();
    expect((await checkPmdSource(entry, "a\n%PMD:end")).problems).toMatchObject([
      { line: 2, code: "reserved-line" },
    ]);
  });

  it("is no error when it can't be made", async () => {
    const { entry, file } = await open();
    await fs.rm(file);
    expect(await checkPmdSource(entry, "a")).toMatchObject({ problems: [], unchecked: true });
  });
});
