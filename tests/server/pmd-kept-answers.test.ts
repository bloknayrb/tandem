/**
 * An answer in a `.pmd`'s form section whose field is deleted, through the real
 * open and save: it leaves the file, a copy of the file is kept, the user is
 * told without a word of it, and undoing the deletion brings it back.
 */
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-pmd-ans-${cryptoMod.randomUUID()}`);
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
import { openFromDisk } from "../../src/server/documents/open.js";
import { keptAnswers } from "../../src/server/documents/pmd-kept-answers.js";
import { reloadFromDisk } from "../../src/server/documents/watcher.js";
import {
  docBackupSnapshotPath,
  docBackupsRoot,
  listDocBackups,
} from "../../src/server/file-io/doc-backup.js";
import { yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { savePmd } from "../../src/server/file-io/pmd/file.js";
import {
  closeDocumentById,
  renameDocument,
  saveDocumentToDisk,
} from "../../src/server/mcp/document-service.js";
import { getBuffer, resetForTesting, subscribe } from "../../src/server/notifications.js";
import { resolveAppDataDir, SESSION_DIR } from "../../src/server/platform.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { BROWSER_ORIGIN, withBrowser } from "../../src/shared/origins.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const FILE =
  "%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\nName: :field{name=who}\n\nCity: :field{name=city}\n\nEnd.\n" +
  "%PMD:form\nwho: Ann-secret\ncity: Oslo-secret\n%PMD:end\n";

let dir: string;

/** The file open in the editor, with the editor's undo. */
async function open(name: string, text = FILE) {
  const file = path.join(dir, name);
  await fs.writeFile(file, text, "utf-8");
  const { documentId: id } = await openFromDisk(file);
  const doc = getOrCreateDocument(id);
  const body = doc.getXmlFragment("default");
  const undo = new Y.UndoManager(body, {
    captureTimeout: 0,
    trackedOrigins: new Set([BROWSER_ORIGIN]),
  });
  return {
    id,
    doc,
    undo,
    remove: (at: number) => withBrowser(doc, () => body.delete(at, 1)),
    save: async (source: "manual" | "mcp" = "manual") =>
      JSON.stringify(await saveDocumentToDisk(id, source)),
    read: () => fs.readFile(file, "utf-8"),
    file,
  };
}

const form = (text: string) => /%PMD:form\n([\s\S]*?)%PMD:end/.exec(text)?.[1] ?? null;

beforeEach(async () => {
  clearOpenDocs();
  resetForTesting();
  await fs.mkdir(SESSION_DIR, { recursive: true });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pmd-ans-"));
});

afterEach(async () => {
  clearOpenDocs();
  await fs.rm(SESSION_DIR, { recursive: true, force: true }).catch(() => {});
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

afterAll(teardownFileAppDataDir);

describe("a form answer whose field was deleted", () => {
  it("leaves the file, is told without its text, and comes back with an undo", async () => {
    const f = await open("undo.pmd");
    f.remove(0);
    const said = await f.save();
    expect(form(await f.read())).toBe("city: Oslo-secret\n");
    expect(said).toContain("1 form answer was left out of the file");
    expect(said).toContain("The file from before is in Version history.");
    expect(said).not.toContain("secret");

    f.undo.undo();
    const again = await f.save();
    expect(form(await f.read())).toBe("city: Oslo-secret\nwho: Ann-secret\n");
    expect(again).toContain("1 form answer was put back");
    expect(again).not.toContain("secret");
    expect(keptAnswers(f.doc)).toEqual([]);
  });

  it("is kept over several saves, and the section goes when none is left", async () => {
    const f = await open("several.pmd");
    f.remove(0);
    await f.save();
    f.remove(0);
    await f.save();
    expect(form(await f.read())).toBeNull();
    f.undo.undo();
    f.undo.undo();
    await f.save();
    expect(
      form(await f.read())
        ?.split("\n")
        .sort(),
    ).toEqual(["", "city: Oslo-secret", "who: Ann-secret"]);
  });

  it("has a copy of the file from before, though this run already kept one", async () => {
    const f = await open("copy.pmd");
    withBrowser(f.doc, () => {
      const last = f.doc.getXmlFragment("default").get(2) as Y.XmlElement;
      (last.get(0) as Y.XmlText).insert(0, "The ");
    });
    await f.save();
    f.remove(0);
    await f.save();
    const root = resolveAppDataDir();
    const copies = await listDocBackups(f.file, root);
    expect(copies).toHaveLength(2);
    const texts = await Promise.all(
      copies.map((c) => fs.readFile(docBackupSnapshotPath(f.file, root, c.name) ?? "", "utf-8")),
    );
    expect(texts.some((t) => t.includes("The End.") && t.includes("who: Ann-secret"))).toBe(true);
  });

  it("is told to the user in the editor when Claude saved, in the next window if there is none", async () => {
    const f = await open("claude.pmd");
    const about = () => getBuffer().filter((n) => n.message.includes("form answer"));
    f.remove(0);
    await f.save("mcp");
    expect(about()).toEqual([]);
    subscribe(() => {}, { ownWindow: true });
    await vi.waitFor(() => expect(about()).toHaveLength(1));
    expect(about().map((n) => n.message)).toEqual([
      expect.stringMatching(/^claude\.pmd: 1 form answer was left out/),
    ]);
    f.remove(0);
    await f.save("mcp");
    expect(about()).toHaveLength(2);
    expect(JSON.stringify(getBuffer())).not.toContain("secret");
  });

  it("says so when no copy of the file could be kept", async () => {
    const f = await open("no-copy.pmd");
    await fs.mkdir(resolveAppDataDir(), { recursive: true });
    const root = docBackupsRoot(resolveAppDataDir());
    await fs.rm(root, { recursive: true, force: true });
    await fs.writeFile(root, "in the way");
    f.remove(0);
    const said = await f.save();
    await fs.rm(root);
    expect(form(await f.read())).toBe("city: Oslo-secret\n");
    expect(said).toContain("they can only come back while this file stays open here");
    expect(said).not.toContain("Version history");
  });

  it("is let go by a reload, and by closing the file", async () => {
    const f = await open("reload.pmd");
    f.remove(0);
    await f.save();
    expect(keptAnswers(f.doc)).toEqual([["who", "Ann-secret"]]);
    await reloadFromDisk(f.id, f.file, "pmd");
    expect(keptAnswers(f.doc)).toEqual([]);

    f.remove(0);
    await f.save();
    await closeDocumentById(f.id);
    await openFromDisk(f.file);
    expect(keptAnswers(getOrCreateDocument(f.id))).toEqual([]);
  });

  it("stays with the file when another Y.Doc takes the place of a reloaded one", async () => {
    const f = await open("swap.pmd");
    await reloadFromDisk(f.id, f.file, "pmd");
    f.remove(0);
    await f.save();
    const swapped = new Y.Doc();
    Y.applyUpdate(swapped, Y.encodeStateAsUpdate(f.doc));
    createHocuspocusLifecycle().onDocSwapped(f.id, swapped, f.doc);
    expect(keptAnswers(swapped)).toEqual([["who", "Ann-secret"]]);
    swapped.destroy();
  });

  it("does not come back with a swap after a reload let it go", async () => {
    const f = await open("swap-after.pmd");
    f.remove(0);
    await f.save();
    await reloadFromDisk(f.id, f.file, "pmd");
    const swapped = new Y.Doc();
    createHocuspocusLifecycle().onDocSwapped(f.id, swapped, f.doc);
    expect(keptAnswers(swapped)).toEqual([]);
    swapped.destroy();
  });

  it("comes back after the file was renamed", async () => {
    const f = await open("before.pmd");
    f.remove(0);
    await f.save();
    expect(await renameDocument(f.id, "after.pmd")).toMatchObject({ status: "renamed" });
    f.undo.undo();
    await f.save();
    expect(form(await fs.readFile(path.join(dir, "after.pmd"), "utf-8"))).toContain(
      "who: Ann-secret",
    );
  });

  it("is the one that was shown, of two with the same name", async () => {
    const f = await open("twice.pmd", FILE.replace("city:", "who: Bob-secret\ncity:"));
    f.remove(0);
    await f.save();
    expect(keptAnswers(f.doc)).toEqual([["who", "Ann-secret"]]);
  });

  it("is in the live pages and the PDF once the field is back, before a save", async () => {
    const f = await open("live.pmd");
    f.remove(0);
    await f.save();
    f.undo.undo();
    const kept = keptAnswers(f.doc);
    const merged = savePmd(await f.read(), yDocToMdast(f.doc), undefined, kept);
    expect(form(merged.text)).toContain("who: Ann-secret");
    for (const route of ["pmd-pages.ts", "pmd-pdf.ts"]) {
      const source = await fs.readFile(
        path.resolve(import.meta.dirname, "../../src/server/mcp/routes", route),
        "utf-8",
      );
      expect(source, route).toMatch(/keptAnswers\(doc\)/);
    }
  });
});
