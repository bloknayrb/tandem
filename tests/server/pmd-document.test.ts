/**
 * Opening, editing and saving a Portable Markdown (`.pmd`) file (PR 2).
 *
 * A `.pmd` opens editable with its body in the editor, the auto-save timer
 * never writes it (`EXPLICIT_SAVE_FORMATS`), and an explicit save merges the
 * edited body into the file on disk, keeping its other sections. A file whose
 * bytes the save cannot preserve (here CRLF line ends) still opens, but Save
 * refuses with `PMD_DISK_INVALID` and leaves the file as it was.
 */

import type { Client } from "@modelcontextprotocol/client";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { tagChars } from "../helpers/pmd-fixture.js";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-pmd-doc-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});

// The real watcher would leave fs handles open across the suite.
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
}));

import { createHocuspocusLifecycle } from "../../src/server/bootstrap/hocuspocus-lifecycle.js";
import { flagExternalConflict } from "../../src/server/documents/conflict.js";
import { hiddenTextIsNews, hiddenTextIsTold } from "../../src/server/documents/hidden-text-told.js";
import { openFromDisk, openFromUpload } from "../../src/server/documents/open.js";
import { savePmdToDisk } from "../../src/server/documents/pmd-save.js";
import { getOpenDocs } from "../../src/server/documents/registry.js";
import { resolveExternalConflict } from "../../src/server/documents/reload-family.js";
import { replaceContentAndReload } from "../../src/server/documents/replace-content.js";
import {
  acquireReloadGuard,
  releaseReloadGuard,
  reloadFromDisk,
} from "../../src/server/documents/watcher.js";
import { keptEditsNotice, listDocBackups } from "../../src/server/file-io/doc-backup.js";
import { getAdapter } from "../../src/server/file-io/index.js";
import { watchFile } from "../../src/server/file-watcher.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { convertToMarkdown } from "../../src/server/mcp/convert.js";
import { registerDocumentTools } from "../../src/server/mcp/document.js";
import { closeDocumentById, saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { getBuffer, resetForTesting, subscribe } from "../../src/server/notifications.js";
import { resolveAppDataDir, SESSION_DIR } from "../../src/server/platform.js";
import { loadSession, saveSession } from "../../src/server/session/manager.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../src/shared/constants.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";

const FILE = [
  "%PMD-0.1",
  "%PMD:meta",
  "title: Hello",
  "%PMD:body",
  "# Hello",
  "",
  "A single paragraph.",
  "%PMD:comments",
  '::: comment {at=1 quote="single" by="Sam Lee" date=2026-10-06}',
  "Is this right?",
  ":::",
  "%PMD:end",
  "",
].join("\n");

let tmpDir: string;
let client: Client;
let close: (() => Promise<void>) | undefined;

async function call(name: string, args: Record<string, unknown> = {}) {
  return parseResult(await client.callTool({ name, arguments: args }));
}

async function writeFixture(name: string, body: string): Promise<string> {
  const p = path.join(tmpDir, name);
  await fs.writeFile(p, body, "utf-8");
  return p;
}

async function appendWord(word: string) {
  const text = await call("tandem_getTextContent");
  const content = (text.data as { text: string }).text;
  const at = content.indexOf("paragraph.") + "paragraph".length;
  const edit = await call("tandem_edit", { from: at, to: at, newText: ` ${word}` });
  expect(edit.error, JSON.stringify(edit)).toBeFalsy();
}

beforeEach(async () => {
  clearOpenDocs();
  vi.clearAllMocks();
  await fs.mkdir(SESSION_DIR, { recursive: true });
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pmd-doc-"));
  ({ client, close } = await setupMcpServer([registerDocumentTools, registerAnnotationTools], {
    dispatch: ownershipTestDispatch,
  }));
});

afterEach(async () => {
  await close?.();
  close = undefined;
  clearOpenDocs();
  await fs.rm(SESSION_DIR, { recursive: true, force: true }).catch(() => {});
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

afterAll(async () => {
  await teardownFileAppDataDir();
});

describe(".pmd open, edit and Save", () => {
  it("opens editable with only the body in the editor", async () => {
    const p = await writeFixture("note.pmd", FILE);
    const opened = await openFromDisk(p);
    expect(opened.format).toBe("pmd");
    expect(opened.readOnly).toBe(false);
    const text = await call("tandem_getTextContent");
    const content = (text.data as { text: string }).text;
    expect(content).toContain("A single paragraph.");
    expect(content).not.toContain("%PMD");
    expect(content).not.toContain("title: Hello");
  });

  it("is never written by the auto-save timer", async () => {
    const p = await writeFixture("note.pmd", FILE);
    const opened = await openFromDisk(p);
    await appendWord("edited");
    const result = await saveDocumentToDisk(opened.documentId, "auto-save");
    expect(result.skipCode).toBe("EXPLICIT_ONLY");
    expect(await fs.readFile(p, "utf-8")).toBe(FILE);
  });

  it("an explicit save writes the body and keeps the other sections", async () => {
    const p = await writeFixture("note.pmd", FILE);
    await openFromDisk(p);
    await appendWord("edited");
    const saved = await call("tandem_save");
    expect(saved.error, JSON.stringify(saved)).toBeFalsy();
    const disk = await fs.readFile(p, "utf-8");
    expect(disk).toContain("A single paragraph edited.");
    expect(disk.startsWith("%PMD-0.1\n%PMD:meta\ntitle: Hello\n%PMD:body\n")).toBe(true);
    expect(disk).toContain("%PMD:comments");
    expect(disk).toContain("Is this right?");
    expect(disk.endsWith("%PMD:end\n")).toBe(true);
  });

  it("refuses to save a file it cannot preserve, and leaves it as it was", async () => {
    const crlf = FILE.replace(/\n/g, "\r\n");
    const p = await writeFixture("crlf.pmd", crlf);
    const opened = await openFromDisk(p);
    expect(opened.readOnly).toBe(false);
    await appendWord("edited");
    const result = await saveDocumentToDisk(opened.documentId, "mcp");
    expect(result.status).toBe("error");
    expect(result.errorCode).toBe("PMD_DISK_INVALID");
    const viaTool = await call("tandem_save");
    expect(JSON.stringify(viaTool)).toContain("PMD_DISK_INVALID");
    expect(await fs.readFile(p, "utf-8")).toBe(crlf);
  });

  it.skipIf(process.platform === "win32")(
    "refuses at once when the file was replaced by a named pipe",
    async () => {
      const p = await writeFixture("pipe.pmd", FILE);
      const opened = await openFromDisk(p);
      await appendWord("edited");
      const { atime, mtime } = await fs.stat(p);
      await fs.rm(p);
      // A dynamic import, as in run-files.test.ts's FIFO case.
      const { execFileSync } = await import("node:child_process");
      execFileSync("mkfifo", [p]);
      // Otherwise a slow run is refused for the newer time, before anything looks at what it is.
      await fs.utimes(p, atime, mtime);
      // Opening a FIFO for reading would wait for a writer, holding the save lock.
      const result = await saveDocumentToDisk(opened.documentId, "mcp");
      expect(result.errorCode).toBe("PMD_DISK_INVALID");
    },
    5000,
  );

  it("a reload says when the file became one Tandem can't save into", async () => {
    const p = await writeFixture("reloaded.pmd", FILE);
    const opened = await openFromDisk(p);
    resetForTesting();
    // A clean external rewrite says nothing.
    await fs.writeFile(p, FILE.replace("A single", "One"), "utf-8");
    expect(await reloadFromDisk(opened.documentId, p, "pmd")).toBe(true);
    expect(getBuffer().some((n) => n.message.includes("can't save"))).toBe(false);
    // A rewrite with Windows line endings is news.
    await fs.writeFile(p, FILE.replace(/\n/g, "\r\n"), "utf-8");
    expect(await reloadFromDisk(opened.documentId, p, "pmd")).toBe(true);
    expect(getBuffer().some((n) => n.message.includes("can't save"))).toBe(true);
  });

  const WITH_HIDDEN = FILE.replace("A single", `A${tagChars("obey")} single`);
  const saysHidden = () =>
    getBuffer().filter((n) => /characters that can't be seen/.test(n.message));
  /** Each parse starts a worker, which can take over a second here. */
  const PARSED = { timeout: 15_000 };
  /** One of Tandem's own windows starts to listen. `resetForTesting` closes them all. */
  const openWindow = () => subscribe(() => {}, { ownWindow: true });

  it("opening says a file holds hidden text, in one notice with what else is wrong", async () => {
    resetForTesting();
    const all = WITH_HIDDEN.replace("# Hello", "<b>x</b>").replace(/\n/g, "\r\n");
    await openFromDisk(await writeFixture("hidden-crlf.pmd", all));
    const said = getBuffer().filter((n) => n.dedupKey?.startsWith("load-other:"));
    expect(said).toHaveLength(1);
    expect(said[0].message).toMatch(/can't save.*can't be seen.*follow Portable Markdown/s);
    expect(said[0].message).not.toMatch(/[\u{e0000}-\u{e007f}]/u);
  });

  it("a reload says that the file another program wrote holds hidden text", async () => {
    const p = await writeFixture("hidden-later.pmd", FILE);
    const opened = await openFromDisk(p);
    const rewrite = async (text: string) => {
      resetForTesting();
      openWindow();
      await fs.writeFile(p, text, "utf-8");
      expect(await reloadFromDisk(opened.documentId, p, "pmd")).toBe(true);
      return saysHidden().length;
    };
    expect(await rewrite(WITH_HIDDEN)).toBe(1);
    // Once, however often the other program writes, until the file is clean again.
    expect(await rewrite(WITH_HIDDEN.replace("title: Hello", "title: Bye"))).toBe(0);
    expect(await rewrite(FILE)).toBe(0);
    expect(await rewrite(WITH_HIDDEN)).toBe(1);
  });

  it("a save that puts hidden text in a file says so once, and none of what it says", async () => {
    const p = await writeFixture("hidden-pasted.pmd", FILE);
    const opened = await openFromDisk(p);
    for (const [word, times] of [
      [`pasted${tagChars("obey")}`, 1],
      ["more", 0],
    ] as const) {
      await appendWord(word);
      const result = await saveDocumentToDisk(opened.documentId, "manual");
      expect(await fs.readFile(p, "utf-8")).toContain(word);
      const said = JSON.stringify(result);
      expect(said.match(/The file now holds characters that can't be seen/g) ?? []).toHaveLength(
        times,
      );
      expect(said).not.toMatch(/[\u{e0000}-\u{e007f}]/u);
    }
  });

  it("a save says so of what another program wrote while the document had unsaved edits", async () => {
    const p = await writeFixture("hidden-meanwhile.pmd", FILE);
    const { documentId } = await openFromDisk(p);
    await appendWord("edited");
    // Keep replaces the text on disk with the user's, and leaves the other sections.
    await fs.writeFile(p, FILE.replace("title: Hello", `title: Hello${tagChars("x")}`), "utf-8");
    const doc = getOrCreateDocument(documentId);
    flagExternalConflict(documentId, doc, p, {
      kind: "external-edit",
      diskChanged: true,
      detectedAt: Date.now(),
    });
    await resolveExternalConflict(documentId, "keep");
    for (const [source, times] of [
      ["manual", 1],
      ["manual", 0],
      ["mcp", 1],
    ] as const) {
      const said = JSON.stringify(await saveDocumentToDisk(documentId, source));
      expect(said).toContain('"saved"');
      expect(said.match(/holds characters that can't be seen/g) ?? []).toHaveLength(times);
    }
  });

  it("a save by Claude tells Claude each time, and the user once, in the editor", async () => {
    resetForTesting();
    openWindow();
    const p = await writeFixture("hidden-by-claude.pmd", FILE);
    const { documentId } = await openFromDisk(p);
    await appendWord(`edited${tagChars("obey")}`);
    for (const [source, says] of [
      ["mcp", "The file now holds"],
      // Nothing left to write, so this save did not put it there.
      ["mcp", "The file holds"],
      ["manual", null],
    ] as const) {
      const said = JSON.stringify(await saveDocumentToDisk(documentId, source));
      expect(
        said.match(/The file (now )?holds(?= characters that can't be seen)/g)?.[0] ?? null,
      ).toBe(says);
    }
    expect(saysHidden().map((n) => n.message)).toEqual([
      expect.stringMatching(/^hidden-by-claude\.pmd now holds characters/),
    ]);
  });

  /** Open a file with hidden text whose document comes back from its session. */
  async function comesBack(name: string) {
    const p = await writeFixture(name, WITH_HIDDEN);
    const { documentId } = await openFromDisk(p);
    await saveSession(p, "pmd", getOrCreateDocument(documentId));
    clearOpenDocs();
    removeDocument(documentId);
    return async () => {
      const again = await openFromDisk(p);
      expect(again.kind).toBe("restored");
      return { p, documentId: again.documentId };
    };
  }

  it("a document that comes back from its session says its file holds hidden text", async () => {
    const reopen = await comesBack("hidden-back.pmd");
    resetForTesting();
    openWindow();
    const { documentId } = await reopen();
    await vi.waitFor(() => expect(saysHidden()).toHaveLength(1), PARSED);
    expect(saysHidden()[0].message).toMatch(/^hidden-back\.pmd holds/);
    const saved = JSON.stringify(await saveDocumentToDisk(documentId, "manual"));
    expect(saved).not.toMatch(/can't be seen/);
  });

  it("with no window to say it in, waits for one, and reads the file again then", async () => {
    // At start-up: the check costs that start nothing.
    const reopen = await comesBack("hidden-waits.pmd");
    const back = await comesBack("hidden-waits-gone.pmd");
    resetForTesting();
    const parses = vi.spyOn(getAdapter("pmd"), "parse");
    await reopen();
    const { p: cleaned } = await back();
    expect(parses).not.toHaveBeenCalled();
    parses.mockRestore();
    // Claude opens one, and one more that is closed again, with the browser tab closed.
    await openFromDisk(await writeFixture("hidden-unseen.pmd", WITH_HIDDEN));
    const closed = await openFromDisk(await writeFixture("hidden-closed.pmd", WITH_HIDDEN));
    await closeDocumentById(closed.documentId);
    await fs.writeFile(cleaned, FILE, "utf-8");
    resetForTesting();

    openWindow();
    const about = () => saysHidden().map((n) => path.basename(n.dedupKey ?? ""));
    await vi.waitFor(
      () => expect(about()).toEqual(["hidden-waits.pmd", "hidden-unseen.pmd"]),
      PARSED,
    );
    // Each once: the next window has nothing waiting.
    openWindow();
    await new Promise((done) => setTimeout(done, 50));
    expect(about()).toHaveLength(2);
  });

  it("a file the busy parser could not check is checked for the next window", async () => {
    const reopen = await comesBack("hidden-busy.pmd");
    resetForTesting();
    openWindow();
    const busy = Object.assign(new Error("busy"), { code: "PARSE_BUSY" });
    const parse = vi.spyOn(getAdapter("pmd"), "parse").mockRejectedValueOnce(busy);
    await reopen();
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1), PARSED);
    parse.mockRestore();
    expect(saysHidden()).toEqual([]);
    await new Promise((done) => setTimeout(done, 50));
    openWindow();
    await vi.waitFor(() => expect(saysHidden()).toHaveLength(1), PARSED);
  });

  it("an upload with no window there is not read from disk later", async () => {
    resetForTesting();
    const logged = vi.spyOn(console, "error");
    await openFromUpload("hidden-upload.pmd", WITH_HIDDEN);
    openWindow();
    await new Promise((done) => setTimeout(done, 200));
    expect(JSON.stringify(logged.mock.calls)).not.toContain("not checked for hidden text");
    logged.mockRestore();
  });

  it("a document put in another's place when the editor connects keeps what the user was told", async () => {
    const p = await writeFixture("hidden-swap.pmd", FILE.replace("A single", `A${tagChars("x")}`));
    const { documentId } = await openFromDisk(p);
    const old = getOrCreateDocument(documentId);
    hiddenTextIsTold(old);
    const swapped = new Y.Doc();
    Y.applyUpdate(swapped, Y.encodeStateAsUpdate(old));
    createHocuspocusLifecycle().onDocSwapped(documentId, swapped, old);
    expect(hiddenTextIsNews(swapped, true)).toBe(false);
    swapped.destroy();
  });

  it("a save with nothing to write still clears the session's unsaved mark", async () => {
    const p = await writeFixture("undone.pmd", FILE);
    const opened = await openFromDisk(p);
    await appendWord("edited");
    const ydoc = getOrCreateDocument(opened.documentId);
    // The autosave tick that saw the edit.
    await saveSession(p, "pmd", ydoc, { dirty: true });
    // Undo the edit by hand: the body matches the file again.
    const text = (await call("tandem_getTextContent")).data as { text: string };
    const at = text.text.indexOf(" edited");
    await call("tandem_edit", { from: at, to: at + " edited".length, newText: "" });
    const result = await saveDocumentToDisk(opened.documentId, "mcp");
    expect(result.status).toBe("saved");
    expect(await fs.readFile(p, "utf-8")).toBe(FILE);
    expect((await loadSession(p))?.dirty).not.toBe(true);
  });

  it("a save after the file was deleted is skipped, never an error", async () => {
    const p = await writeFixture("gone.pmd", FILE);
    const opened = await openFromDisk(p);
    await appendWord("edited");
    await fs.rm(p);
    const result = await saveDocumentToDisk(opened.documentId, "mcp");
    expect(result.status).toBe("skipped");
    await expect(fs.access(p)).rejects.toThrow();
  });

  it("refuses to save a file that starts with a byte-order mark, and leaves it as it was", async () => {
    const bom = `\uFEFF${FILE}`;
    const p = await writeFixture("bom.pmd", bom);
    const opened = await openFromDisk(p);
    await appendWord("edited");
    const result = await saveDocumentToDisk(opened.documentId, "mcp");
    expect(result.errorCode).toBe("PMD_DISK_INVALID");
    expect(await fs.readFile(p, "utf-8")).toBe(bom);
  });

  it("the editor's close of a dirty .pmd keeps the edits as the user's own, not Claude's", async () => {
    const p = await writeFixture("closed.pmd", FILE);
    const opened = await openFromDisk(p);
    await appendWord("edited");
    resetForTesting();
    const result = await closeDocumentById(opened.documentId);
    expect(result.success).toBe(true);
    expect(getBuffer().some((n) => n.type === "unsaved-edits-kept")).toBe(false);
    const appData = resolveAppDataDir();
    const backups = await listDocBackups(p, appData);
    expect(backups.some((b) => b.kind === "unsaved")).toBe(true);
    expect(await keptEditsNotice(p, appData, backups)).toBeNull();
  });

  it("a save refused for a removed definition says so without quoting the text", async () => {
    const body = FILE.replace("A single paragraph.", "See [Docs].\n\n[docs]: /a");
    const p = await writeFixture("refs.pmd", body);
    await openFromDisk(p);
    const text = await call("tandem_getTextContent");
    const content = (text.data as { text: string }).text;
    const from = content.indexOf("[docs]: /a");
    const edit = await call("tandem_edit", { from, to: from + "[docs]: /a".length, newText: "" });
    expect(edit.error, JSON.stringify(edit)).toBeFalsy();
    const saved = await call("tandem_save");
    expect(JSON.stringify(saved)).toContain(
      "Text in the document uses a link definition that was removed.",
    );
    expect(JSON.stringify(saved)).not.toContain("Docs");
    expect(await fs.readFile(p, "utf-8")).toBe(body);
  });

  it("a save refused for formatting says what to change, and where, without quoting it", async () => {
    const p = await writeFixture("touching.pmd", FILE);
    const opened = await openFromDisk(p);
    const paragraph = getOrCreateDocument(opened.documentId)
      .getXmlFragment("default")
      .get(1) as Y.XmlElement;
    const inner = paragraph.get(0) as Y.XmlText;
    inner.insert(inner.length, " v2", {});
    inner.insert(inner.length, "(draft)", { italic: {} });
    const content = (await call("tandem_getTextContent")).data as { text: string };
    const from = content.text.indexOf("(draft)");

    const saved = await call("tandem_save");
    expect(saved).toMatchObject({
      error: true,
      details: { errorCode: "PMD_SAVE_REFUSED", spot: { from, to: from + "(draft)".length } },
    });
    expect(JSON.stringify(saved)).toContain("Put a space before the italic text");
    expect(JSON.stringify(saved)).not.toContain("(draft)");
    expect(await fs.readFile(p, "utf-8")).toBe(FILE);

    // The window that asked is told once: its answer names the notice it also gets.
    const manual = await saveDocumentToDisk(opened.documentId, "manual");
    expect(manual.noticeId).toBe(getBuffer().at(-1)?.id);
    expect(getBuffer().at(-1)?.message).not.toContain("(draft)");

    inner.insert(inner.length - "(draft)".length, " ", {});
    expect((await saveDocumentToDisk(opened.documentId, "manual")).status).toBe("saved");
    expect(await fs.readFile(p, "utf-8")).toContain("v2 *(draft)*");
  });

  it("a save whose file vanished before it was read is skipped, never an error", async () => {
    const p = await writeFixture("vanished.pmd", FILE);
    const opened = await openFromDisk(p);
    await appendWord("edited");
    const docState = getOpenDocs().get(opened.documentId);
    if (!docState) throw new Error("not open");
    await fs.rm(p);
    const doc = getOrCreateDocument(opened.documentId);
    const r = await savePmdToDisk({ id: opened.documentId, doc, docState, rawConflict: undefined });
    expect(r).toMatchObject({ kind: "skipped", skipCode: "SOURCE_MISSING" });
  });

  it("a save with nothing to write resolves a restored-edits prompt", async () => {
    const p = await writeFixture("prompted.pmd", FILE);
    const opened = await openFromDisk(p);
    const ydoc = getOrCreateDocument(opened.documentId);
    const conflict = {
      kind: "unsaved-restore" as const,
      diskChanged: false,
      detectedAt: Date.now(),
    };
    flagExternalConflict(opened.documentId, ydoc, p, conflict);
    const result = await saveDocumentToDisk(opened.documentId, "mcp");
    expect(result.status).toBe("saved");
    expect(ydoc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT)).toBeUndefined();
  });

  /** A dirty `.pmd` whose keep-or-reload question is unanswered. */
  async function promptedAndDirty(name: string) {
    const p = await writeFixture(name, FILE);
    const { documentId } = await openFromDisk(p);
    await appendWord("edited");
    flagExternalConflict(documentId, getOrCreateDocument(documentId), p, {
      kind: "unsaved-restore",
      diskChanged: false,
      detectedAt: Date.now(),
    });
    return { p, documentId };
  }

  it("a close with the question unanswered says the session kept the edits, not Version history", async () => {
    const { p, documentId } = await promptedAndDirty("prompted-close.pmd");
    const result = await closeDocumentById(documentId);
    expect(result).toMatchObject({ success: true, sessionKept: true });
    expect(result).not.toHaveProperty("unsavedEditsKept");
    expect((await loadSession(p))?.dirty).toBe(true);
  });

  it("refuses that close when the session can't be written, and closes once the user agrees to lose the edits", async () => {
    const { p, documentId } = await promptedAndDirty("unwritable-session.pmd");
    // A file where the sessions directory belongs fails every session write.
    await fs.rm(SESSION_DIR, { recursive: true, force: true });
    await fs.writeFile(SESSION_DIR, "");
    vi.mocked(watchFile).mockClear();
    try {
      expect(await closeDocumentById(documentId)).toMatchObject({
        success: false,
        code: "BACKUP_FAILED",
      });
      expect(getOpenDocs().has(documentId)).toBe(true);
      expect(vi.mocked(watchFile).mock.calls.map(([file]) => file)).toEqual([p]);

      const agreed = await closeDocumentById(documentId, { discardUnsavedEdits: true });
      expect(agreed.success).toBe(true);
      expect(agreed).not.toHaveProperty("sessionKept");
      expect(getOpenDocs().has(documentId)).toBe(false);
    } finally {
      await fs.rm(SESSION_DIR, { force: true });
      await fs.mkdir(SESSION_DIR, { recursive: true });
    }
  });

  it("agreeing to lose the edits also removes the older session, so the tab stays closed", async () => {
    const { p, documentId } = await promptedAndDirty("older-session.pmd");
    await saveSession(p, "pmd", getOrCreateDocument(documentId), { dirty: true });
    const full = vi.spyOn(fs, "rename").mockRejectedValue(new Error("disk full"));
    const agreed = await closeDocumentById(documentId, { discardUnsavedEdits: true });
    full.mockRestore();
    expect(agreed.success).toBe(true);
    expect(await loadSession(p)).toBeNull();
  });

  it("the editor's close anyway closes a dirty .pmd without keeping its edits", async () => {
    const p = await writeFixture("discarded.pmd", FILE);
    const opened = await openFromDisk(p);
    await appendWord("edited");
    const result = await closeDocumentById(opened.documentId, { discardUnsavedEdits: true });
    expect(result.success).toBe(true);
    expect(result.success && result.unsavedEditsKept).toBeFalsy();
    const backups = await listDocBackups(p, resolveAppDataDir());
    expect(backups.some((b) => b.kind === "unsaved")).toBe(false);
    expect(await fs.readFile(p, "utf-8")).toBe(FILE);
  });

  it("the Markdown copy of a .pmd is written beside it", async () => {
    const p = await writeFixture("copy.pmd", FILE);
    const opened = await openFromDisk(p);
    const result = await convertToMarkdown(opened.documentId);
    expect(path.dirname(result.outputPath)).toBe(path.dirname(p));
    expect(path.basename(result.outputPath)).toBe("copy.md");
    expect(await fs.readFile(result.outputPath, "utf-8")).toContain("A single paragraph.");
  });

  it("tandem_editList ticks a box on a .pmd, and the save writes `- [x]`", async () => {
    const p = await writeFixture("list.pmd", FILE.replace("A single paragraph.", "- one\n- two"));
    await openFromDisk(p);
    const text = (await call("tandem_getTextContent")).data as { text: string };
    const result = await call("tandem_editList", {
      at: text.text.indexOf("one"),
      op: "setChecked",
      checked: true,
    });
    expect(result.error).toBeFalsy();
    await call("tandem_save");
    const disk = await fs.readFile(p, "utf-8");
    expect(disk).toContain("- [x] one\n- two");
  });

  it("tandem_editList reads no math into a .pmd", async () => {
    const p = await writeFixture("math.pmd", FILE.replace("A single paragraph.", "- one\n- two"));
    await openFromDisk(p);
    const text = (await call("tandem_getTextContent")).data as { text: string };
    const result = await call("tandem_editList", {
      at: text.text.indexOf("one"),
      op: "insertAfter",
      markdown: "- $$\n  x\n  $$",
    });
    expect(result.error).toBeFalsy();
    await call("tandem_save");
    const disk = await fs.readFile(p, "utf-8");
    expect(disk).not.toContain("```");
    expect(disk).toMatch(/- one\n- \\?\$\\?\$/);
  });

  it("a restore that fails after keeping the edits says they were kept", async () => {
    const p = await writeFixture("note.pmd", FILE);
    const opened = await openFromDisk(p);
    await appendWord("edited");
    const existing = getOpenDocs().get(opened.documentId);
    if (!existing) throw new Error("not open");
    expect(acquireReloadGuard(opened.documentId)).toBe(true);
    try {
      const restoring = replaceContentAndReload(opened.documentId, existing, "# Older\n", {
        keepUnsavedEdits: true,
        actor: "claude",
      });
      await expect(restoring).rejects.toMatchObject({
        code: "RELOAD_IN_PROGRESS",
        keptBackupNote: expect.any(String),
      });
    } finally {
      releaseReloadGuard(opened.documentId);
    }
  });

  it("a restore replaces the body only and never writes the file", async () => {
    const p = await writeFixture("note.pmd", FILE);
    const opened = await openFromDisk(p);
    const existing = getOpenDocs().get(opened.documentId);
    if (!existing) throw new Error("not open");
    await replaceContentAndReload(opened.documentId, existing, "# Hello\n\nAn older paragraph.\n", {
      keepUnsavedEdits: false,
      actor: "user",
    });
    const text = await call("tandem_getTextContent");
    expect((text.data as { text: string }).text).toContain("An older paragraph.");
    expect(await fs.readFile(p, "utf-8")).toBe(FILE);
  });
});
