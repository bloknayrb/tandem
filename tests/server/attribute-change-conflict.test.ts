/**
 * A file whose attributes changed is not a file that changed. Clearing
 * Read-only, as the read-only banner asks, makes `fs.watch` report a `change`,
 * and a document with unsaved edits then got the "changed on disk" conflict,
 * which refused the very save the banner had promised. Real watcher, real files.
 */

import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readPendingConflict } from "../../src/server/documents/conflict.js";
import { resetForTesting as resetDirtyState } from "../../src/server/documents/dirty.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { isUnchangedOnDisk, unwatchFile } from "../../src/server/file-watcher.js";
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

async function openDirty() {
  await fs.writeFile(file, "Original.\n");
  await fs.utimes(file, OLD, OLD);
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

describe("an attribute change under unsaved edits", () => {
  it("raises no conflict, and the next save lands", async () => {
    const { id, doc } = await openDirty();
    await fs.chmod(file, 0o444);
    await settle();
    await fs.chmod(file, 0o644);
    await settle();
    expect(readPendingConflict(doc)).toBeUndefined();

    expect(await saveDocumentToDisk(id, "manual")).toMatchObject({ status: "saved" });
    expect(await fs.readFile(file, "utf-8")).toBe("Original.\n\nUnsaved.\n");
  });

  it("raises none after Tandem's own save either", async () => {
    const { id, doc } = await openDirty();
    await saveDocumentToDisk(id, "manual");
    type(doc, "More.");
    await fs.chmod(file, 0o444);
    await fs.chmod(file, 0o644);
    await settle();
    expect(await isUnchangedOnDisk(file)).toBe(true);
    expect(readPendingConflict(doc)).toBeUndefined();
  });

  it("still raises one for new content, even of the same length", async () => {
    const { doc } = await openDirty();
    await fs.writeFile(file, "0riginal.\n");
    await settle();
    expect(readPendingConflict(doc)).toMatchObject({ kind: "external-edit", diskChanged: true });
  });

  it("still raises one after Tandem's save when the modified time was put back", async () => {
    const { id, doc } = await openDirty();
    await saveDocumentToDisk(id, "manual");
    const { atime, mtime } = await fs.stat(file);
    type(doc, "More.");
    await fs.writeFile(file, "0riginal.\n\nUnsaved.\n");
    await fs.utimes(file, atime, mtime);
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });

  it("still raises one when only the modified time moved: the save guard would refuse", async () => {
    const { doc } = await openDirty();
    await fs.utimes(file, new Date(), new Date());
    await settle();
    expect(readPendingConflict(doc)).toBeDefined();
  });
});
