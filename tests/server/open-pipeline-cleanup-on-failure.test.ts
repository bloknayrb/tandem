import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

// Isolated app-data dir, mirroring open-pipeline-transact-batching.test.ts.
vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-cleanup-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return {
    ...original,
    SESSION_DIR: pathMod.join(appDataDir, "sessions"),
  };
});

vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
}));

// Mock loadMarkdownTree to land some content into the fragment, THEN throw. This
// exercises the catch-block cleanup path: without the cleanup transact, the
// partial XmlText would persist in the Hocuspocus-cached Y.Doc and a retry
// would inherit poisoned state. With the cleanup, the fragment ends empty.
//
// The factory imports yjs dynamically so the mock body can build a Y.XmlText
// at call time (vi.mock factories run at module-init before regular imports).
const PARTIAL_WRITE_MARKER = "partial-write-before-throw";
vi.mock(import("../../src/server/file-io/markdown"), async () => {
  const Y_runtime = await import("yjs");
  return {
    // `loadMarkdownTree` is what the md adapter's apply calls since #2610.
    loadMarkdownTree: vi.fn((doc: import("yjs").Doc) => {
      const fragment = doc.getXmlFragment("default");
      const xmlText = new Y_runtime.XmlText();
      fragment.push([xmlText]);
      xmlText.insert(0, PARTIAL_WRITE_MARKER);
      throw new Error("simulated populate failure after partial write");
    }),
  };
});

import { openFromDisk } from "../../src/server/documents/open.js";
import { removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { docIdFromPath } from "../../src/server/mcp/document-model.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { INTERNAL_ORIGIN } from "../../src/shared/origins.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";

let tmpDir: string;

beforeEach(async () => {
  for (const id of [...getOpenDocs().keys()]) {
    removeDoc(id);
  }
  setActiveDocId(null);
  vi.clearAllMocks();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-cleanup-"));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

afterAll(async () => {
  await teardownFileAppDataDir();
});

interface UpdateRecord {
  origin: unknown;
  changedTypes: Set<Y.AbstractType<Y.YEvent<any>>>;
}

describe("populateDocFromContent — cleanup on populate failure", () => {
  it("clears partial fragment content and rethrows the original error", async () => {
    const filePath = path.join(tmpDir, "doomed.md");
    await fs.writeFile(filePath, "# Header\n\nthis content never lands because the mock throws");

    // Pre-subscribe to the Y.Doc the opener will reuse.
    const docId = docIdFromPath(filePath);
    const doc = getOrCreateDocument(docId);
    const updates: UpdateRecord[] = [];
    const listener = (txn: Y.Transaction) => {
      updates.push({ origin: txn.origin, changedTypes: new Set(txn.changed.keys()) });
    };
    doc.on("afterTransaction", listener);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(openFromDisk(filePath)).rejects.toThrow(
      "simulated populate failure after partial write",
    );

    doc.off("afterTransaction", listener);
    const errCalls = [...errSpy.mock.calls];
    errSpy.mockRestore();

    // Cleanup ran: partial XmlText was deleted from the fragment.
    expect(doc.getXmlFragment("default").length).toBe(0);

    // The fragment was touched at least twice: once when the partial write
    // landed (Yjs flushes via afterTransaction in the failed transact's
    // finally), and once by the cleanup transact. Both must be INTERNAL_ORIGIN
    // post-ADR-031 (populate + cleanup-after-failure are both withInternal).
    const fragment = doc.getXmlFragment("default");
    // AbstractType is invariant in its event-type param, so YXmlFragment (AbstractType<YXmlEvent>)
    // doesn't structurally match Set<AbstractType<YEvent<any>>> even though it's the same
    // runtime Set.has() identity check as txn.changed uses.
    const fragmentTouches = updates.filter((u) =>
      u.changedTypes.has(fragment as unknown as Y.AbstractType<Y.YEvent<any>>),
    );
    expect(fragmentTouches.length).toBeGreaterThanOrEqual(2);
    for (const u of fragmentTouches) {
      expect(u.origin).toBe(INTERNAL_ORIGIN);
    }

    // Structured-log shape fired with the static-literal first arg.
    const cleanupLog = errCalls.find(
      (call) =>
        typeof call[0] === "string" && call[0].includes("populateDocFromContent: populate failed"),
    );
    expect(cleanupLog).toBeDefined();
  });
});
