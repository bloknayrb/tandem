import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";

import { describeCall } from "../../../src/server/acp/permission-view.js";
import {
  isDirty,
  resetForTesting as resetDirtyState,
} from "../../../src/server/documents/dirty.js";
import { openFromDisk } from "../../../src/server/documents/open.js";
import { addDoc } from "../../../src/server/documents/registry-testing.js";
import { autoSaveAllToDisk, getOpenDocs } from "../../../src/server/mcp/document-service.js";
import { getOrCreateDocument } from "../../../src/server/yjs/provider.js";
import { withBrowser } from "../../../src/shared/origins.js";
import { clearOpenDocs } from "../../helpers/doc-service.js";

/**
 * What a save card says about the file, against what the autosave then does to
 * a real one. A user who denies a save is told by this card whether that keeps
 * the changes they allowed out of the file.
 */

let dir: string;

beforeEach(async () => {
  clearOpenDocs();
  resetDirtyState();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-saving-card-"));
});

afterEach(async () => {
  clearOpenDocs();
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

function append(documentId: string): void {
  const ydoc = getOrCreateDocument(documentId);
  withBrowser(ydoc, () => {
    const block = new Y.XmlElement("paragraph");
    ydoc.getXmlFragment("default").push([block]);
    block.push([new Y.XmlText("An allowed change.")]);
  });
}

async function editedDocument(name: string, over: { readOnly?: boolean; source?: "upload" } = {}) {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, "Before.\n");
  const { documentId } = await openFromDisk(filePath);
  addDoc(documentId, { ...getOpenDocs().get(documentId)!, ...over });
  append(documentId);
  return { documentId, filePath };
}

describe("a save card and the autosave", () => {
  it.each([
    ["plan.md", {}, "by-itself"],
    ["plan.txt", {}, "by-itself"],
    ["plan.html", {}, undefined],
    ["plan.md", { readOnly: true }, undefined],
    ["plan.md", { source: "upload" as const }, undefined],
  ])("%s %o: the card says %s, and the autosave agrees", async (name, over, saving) => {
    const { documentId, filePath } = await editedDocument(name, over);
    const card = describeCall("tandem_save", { documentId });
    expect(card.blocked).toBeUndefined();
    expect(card.target?.saving).toBe(saving);

    await autoSaveAllToDisk();
    const written = (await fs.readFile(filePath, "utf-8")).includes("An allowed change.");
    expect(written).toBe(saving === "by-itself");
    // The card can be up while that happens, and an Allow still has to match it.
    expect(describeCall("tandem_save", { documentId })).toEqual(card);
  });

  it("says a .pmd is written only when asked, and the autosave leaves it alone", async () => {
    const filePath = path.join(dir, "plan.pmd");
    await fs.copyFile(new URL("../../fixtures/pmd/invoice.pmd", import.meta.url), filePath);
    const before = await fs.readFile(filePath);
    const { documentId } = await openFromDisk(filePath);
    append(documentId);
    expect(isDirty(documentId)).toBe(true);
    const { target } = describeCall("tandem_save", { documentId });
    expect(target?.saving).toBe("when-asked");

    await autoSaveAllToDisk();
    expect((await fs.readFile(filePath)).equals(before)).toBe(true);
  });

  it("is said on a save only", async () => {
    const { documentId } = await editedDocument("plan.md");
    expect(describeCall("tandem_close", { documentId }).target).not.toHaveProperty("saving");
  });
});
