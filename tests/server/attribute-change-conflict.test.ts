/**
 * Clearing Read-only, as the read-only banner asks, makes `fs.watch` report a
 * `change`, and the document then got the "changed on disk" conflict, which
 * refused the very save the banner had promised. Real watcher, real files.
 */

import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { readPendingConflict } from "../../src/server/documents/conflict.js";
import { resetForTesting as resetDirtyState } from "../../src/server/documents/dirty.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import {
  reloadDocumentFromMarkdown,
  resolveExternalConflict,
} from "../../src/server/documents/reload-family.js";
import { unwatchFile } from "../../src/server/file-watcher.js";
import { saveDocumentToDisk } from "../../src/server/mcp/document-service.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { withBrowser } from "../../src/shared/origins.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const OLD = new Date(Date.now() - 60_000);
/** Longer than the watcher's 500 ms debounce, with room for a slow machine. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 1200));

let tmpDir: string;
let file: string;

function type(doc: Y.Doc, text: string): void {
  withBrowser(doc, () => {
    const p = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    p.insert(0, [t]);
    const body = doc.getXmlFragment("default");
    body.insert(body.length, [p]);
    t.insert(0, text);
  });
}

async function openDirty(mode = 0o644) {
  await fs.writeFile(file, "Original.\n");
  await fs.utimes(file, OLD, OLD);
  await fs.chmod(file, mode);
  const { documentId: id } = await openFromDisk(file);
  const doc = getOrCreateDocument(id);
  type(doc, "Unsaved.");
  return { id, doc };
}

beforeEach(async () => {
  clearOpenDocs();
  resetDirtyState();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-attribute-change-"));
  file = path.join(tmpDir, "notes.md");
});

afterEach(async () => {
  unwatchFile(file);
  clearOpenDocs();
  await fs.chmod(file, 0o644).catch(() => {});
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

/** Root can write any file, so the probe is stubbed for that one save. */
async function refuseSave(id: string) {
  vi.spyOn(fs, "access").mockRejectedValue(Object.assign(new Error("stub"), { code: "EPERM" }));
  expect(await saveDocumentToDisk(id, "manual")).toMatchObject({ skipCode: "READ_ONLY_FILE" });
  vi.restoreAllMocks();
}

/** Edits whose save was refused because the file is read-only. */
async function refused() {
  const { id, doc } = await openDirty(0o444);
  await refuseSave(id);
  await new Promise((resolve) => setTimeout(resolve, 2100)); // The user goes to Properties.
  await fs.chmod(file, 0o644);
  return { id, doc };
}

describe("after a save refused by a read-only file", () => {
  it("clearing Read-only raises no conflict, and the next save lands", async () => {
    const { id, doc } = await refused();
    await settle();
    expect(readPendingConflict(doc)).toBeUndefined();

    expect(await saveDocumentToDisk(id, "manual")).toMatchObject({ status: "saved" });
    expect(await fs.readFile(file, "utf-8")).toBe("Original.\n\nUnsaved.\n");
  });

  it("another program's edit still raises one, with the same length and modified time", async () => {
    const { doc } = await refused();
    await fs.writeFile(file, "0riginal.\n");
    await fs.utimes(file, OLD, OLD);
    await settle();
    expect(readPendingConflict(doc)).toMatchObject({ kind: "external-edit", diskChanged: true });
  });

  it("a moved modified time still raises one: the save guard would refuse", async () => {
    const { doc } = await refused();
    await fs.utimes(file, new Date(), new Date());
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("after Keep, putting the old version back raises one again", async () => {
    const { id, doc } = await refused();
    await fs.writeFile(file, "Theirs.\n");
    await settle();
    await resolveExternalConflict(id, "keep");
    expect(readPendingConflict(doc)).toBeUndefined();
    await fs.writeFile(file, "Original.\n");
    await fs.utimes(file, OLD, OLD);
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("a second refused save does not adopt an edit whose event is still on its way", async () => {
    const { id, doc } = await refused();
    await fs.writeFile(file, "0riginal.\n");
    await fs.utimes(file, OLD, OLD);
    await refuseSave(id);
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("a first refused save does not adopt one either", async () => {
    const { id, doc } = await openDirty();
    await fs.writeFile(file, "0riginal.\n");
    await fs.utimes(file, OLD, OLD);
    await refuseSave(id);
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("nor does the refused save of a source-view commit", async () => {
    const { id, doc } = await openDirty();
    await fs.writeFile(file, "Theirs.\n");
    vi.spyOn(fs, "access").mockRejectedValue(Object.assign(new Error("stub"), { code: "EPERM" }));
    await reloadDocumentFromMarkdown(id, "Committed.\n");
    vi.restoreAllMocks();
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("without a refused save, an edit that keeps the modified time raises one", async () => {
    const { doc } = await openDirty();
    await fs.writeFile(file, "0riginal.\n");
    await fs.utimes(file, OLD, OLD);
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });
});
