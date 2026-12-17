/**
 * Opening, editing and saving a Portable Markdown (`.pmd`) file (PR 2).
 *
 * A `.pmd` opens editable with its body in the editor, the auto-save timer
 * never writes it (`EXPLICIT_SAVE_FORMATS`), and an explicit save merges the
 * edited body into the file on disk, keeping its other sections. A file whose
 * bytes the save cannot preserve (here CRLF line ends) still opens, but Save
 * refuses with `PMD_DISK_INVALID` and leaves the file as it was.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { openFromDisk } from "../../src/server/documents/open.js";
import { getOpenDocs } from "../../src/server/documents/registry.js";
import { replaceContentAndReload } from "../../src/server/documents/replace-content.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { registerDocumentTools } from "../../src/server/mcp/document.js";
import { saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { SESSION_DIR } from "../../src/server/platform.js";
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
      await fs.rm(p);
      // A dynamic import, as in run-files.test.ts's FIFO case.
      const { execFileSync } = await import("node:child_process");
      execFileSync("mkfifo", [p]);
      // Opening a FIFO for reading would wait for a writer, holding the save lock.
      const result = await saveDocumentToDisk(opened.documentId, "mcp");
      expect(result.errorCode).toBe("PMD_DISK_INVALID");
    },
    5000,
  );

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
