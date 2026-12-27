import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock("../../src/server/platform", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  return {
    ...original,
    SESSION_DIR: pathMod.join(osMod.tmpdir(), `tandem-test-skip-${cryptoMod.randomUUID()}`),
  };
});

// Counts session writes. A skip is "no write happened", which file contents
// cannot show: only the timestamp differs between two writes of one state.
const writes = vi.hoisted(() => ({ count: 0, onWrite: null as null | (() => void) }));
vi.mock(import("../../src/server/file-io/index.js"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    atomicWrite: (async (...args: Parameters<typeof original.atomicWrite>) => {
      writes.count++;
      writes.onWrite?.();
      return original.atomicWrite(...args);
    }) as typeof original.atomicWrite,
  };
});

import { SESSION_DIR } from "../../src/server/platform";
import {
  deleteSession,
  saveSession,
  sessionKey,
  touchSession,
} from "../../src/server/session/manager.js";
import { MAX_UNWRITTEN_MS } from "../../src/server/session/save-skip.js";
import {
  Y_MAP_ANNOTATIONS,
  Y_MAP_DOCUMENT_META,
  Y_MAP_READ_ONLY,
} from "../../src/shared/constants";
import { withInternal } from "../../src/shared/origins";

const docsRoot = path.join(os.tmpdir(), `tandem-test-skip-docs-${process.pid}`);
let filePath: string;
let doc: Y.Doc;
let n = 0;

const sessionFile = (p = filePath) => path.join(SESSION_DIR, `${sessionKey(p)}.json`);
const text = (d = doc) => d.getText("body");
const edit = (d = doc) => withInternal(d, () => text(d).insert(0, "x"));

/** The 60-second pass's call. Answers whether it wrote. */
async function pass(
  opts: Parameters<typeof saveSession>[3] = {},
  target: Y.Doc = doc,
): Promise<boolean> {
  const before = writes.count;
  await saveSession(filePath, "md", target, { skipIfUnchanged: true, ...opts });
  return writes.count > before;
}

/**
 * Every "must write" case starts here: without a proven skip first, a write
 * could come from a missing record and the case would prove nothing.
 */
async function savedAndIdle(opts: Parameters<typeof saveSession>[3] = {}): Promise<void> {
  expect(await pass(opts)).toBe(true);
  expect(await pass(opts)).toBe(false);
}

beforeEach(async () => {
  await fs.mkdir(docsRoot, { recursive: true });
  await fs.mkdir(SESSION_DIR, { recursive: true });
  filePath = path.join(docsRoot, `doc-${n++}.md`);
  await fs.writeFile(filePath, "# doc\n", "utf-8");
  doc = new Y.Doc();
  withInternal(doc, () => text().insert(0, "hello"));
  writes.onWrite = null;
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await fs.rm(docsRoot, { recursive: true, force: true });
  await fs.rm(SESSION_DIR, { recursive: true, force: true });
});

describe("the 60-second pass skips a session that is provably current", () => {
  it("writes the first time, then leaves an unchanged document alone", async () => {
    await savedAndIdle();
    expect(await pass()).toBe(false);
  });

  it("a caller that does not ask always writes", async () => {
    await savedAndIdle();
    const before = writes.count;
    await saveSession(filePath, "md", doc);
    await saveSession(filePath, "md", doc, { dirty: false });
    expect(writes.count).toBe(before + 2);
  });

  it("only the 60-second pass asks", async () => {
    const src = path.join(__dirname, "../../src/server");
    const askers: string[] = [];
    for (const entry of await fs.readdir(src, { recursive: true })) {
      if (!entry.endsWith(".ts")) continue;
      const code = await fs.readFile(path.join(src, entry), "utf-8");
      if (/skipIfUnchanged: true/.test(code)) askers.push(entry.replace(/\\/g, "/"));
    }
    expect(askers).toEqual(["documents/autosave.ts"]);
  });

  describe("writes again when the document changed", () => {
    it("a text edit", async () => {
      await savedAndIdle();
      edit();
      expect(await pass()).toBe(true);
      expect(await pass()).toBe(false);
    });

    it("an annotation", async () => {
      await savedAndIdle();
      withInternal(doc, () => doc.getMap(Y_MAP_ANNOTATIONS).set("a1", { id: "a1" }));
      expect(await pass()).toBe(true);
    });

    it("a deletion with nothing added", async () => {
      await savedAndIdle();
      withInternal(doc, () => text().delete(0, 2));
      expect(await pass()).toBe(true);
    });

    it("an update that waits for a missing one, which fires no event", async () => {
      await savedAndIdle();
      const other = new Y.Doc();
      const updates: Uint8Array[] = [];
      other.on("update", (u: Uint8Array) => updates.push(u));
      other.getText("body").insert(0, "a");
      other.getText("body").insert(1, "b");
      let events = 0;
      doc.on("update", () => events++);
      // The second update alone: it depends on the first, so it stays pending.
      Y.applyUpdate(doc, updates[1]);
      expect(events).toBe(0);
      expect(doc.store.pendingStructs).not.toBeNull();
      expect(await pass()).toBe(true);
      // A state that holds pending updates is never recorded as current.
      expect(await pass()).toBe(true);
    });

    it("an edit that lands while the session is being written", async () => {
      await savedAndIdle();
      edit();
      writes.onWrite = () => {
        writes.onWrite = null;
        edit();
      };
      expect(await pass()).toBe(true);
      expect(await pass()).toBe(true);
      expect(await pass()).toBe(false);
    });

    it("an edit after Hocuspocus destroyed the Y.Doc, which removes its listeners", async () => {
      await savedAndIdle();
      doc.destroy();
      edit();
      expect(await pass()).toBe(true);
      // Counted afresh from that write: a second edit is seen too.
      expect(await pass()).toBe(false);
      edit();
      expect(await pass()).toBe(true);
    });

    it("a Y.Doc that replaced the saved one, even with the same content", async () => {
      await savedAndIdle();
      const swapped = new Y.Doc();
      Y.applyUpdate(swapped, Y.encodeStateAsUpdate(doc));
      expect(await pass({}, swapped)).toBe(true);
      expect(await pass({}, swapped)).toBe(false);
    });
  });

  describe("writes again when the record's other fields changed", () => {
    it("dirty", async () => {
      await savedAndIdle();
      expect(await pass({ dirty: true })).toBe(true);
      expect(await pass({ dirty: true })).toBe(false);
      expect(await pass({ dirty: false })).toBe(true);
    });

    it("a pending conflict", async () => {
      await savedAndIdle();
      const conflict = { detectedAt: 1, diskMtime: 2 } as never;
      expect(await pass({ conflict })).toBe(true);
      expect(await pass({ conflict })).toBe(false);
    });

    it("the source file's modification time", async () => {
      await savedAndIdle();
      const later = new Date(Date.now() + 5000);
      await fs.utimes(filePath, later, later);
      expect(await pass()).toBe(true);
    });

    it("read-only, set straight on the map", async () => {
      await savedAndIdle();
      withInternal(doc, () => doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_READ_ONLY, true));
      expect(await pass()).toBe(true);
    });
  });

  describe("writes again when the file on disk is not the one last written", () => {
    it("deleted", async () => {
      await savedAndIdle();
      await deleteSession(filePath);
      expect(await pass()).toBe(true);
      expect(await pass()).toBe(false);
    });

    it("its timestamp refreshed by touchSession", async () => {
      await savedAndIdle();
      const before = writes.count;
      // A stamp in the future, or touchSession returns without writing.
      await touchSession(filePath, Date.now() + 60_000);
      expect(writes.count).toBe(before + 1);
      expect(await pass()).toBe(true);
    });

    it("replaced by other bytes", async () => {
      await savedAndIdle();
      await fs.writeFile(sessionFile(), "{}", "utf-8");
      expect(await pass()).toBe(true);
    });
  });

  describe("time", () => {
    it("rewrites an unchanged document once the last write is old enough", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      await savedAndIdle();
      vi.setSystemTime(Date.now() + MAX_UNWRITTEN_MS - 1000);
      expect(await pass()).toBe(false);
      vi.setSystemTime(Date.now() + 1000);
      expect(await pass()).toBe(true);
      expect(await pass()).toBe(false);
    });

    it("is rewritten on the fifth pass at the latest", () => {
      expect(MAX_UNWRITTEN_MS).toBeLessThan(5 * 60_000);
      expect(MAX_UNWRITTEN_MS).toBeGreaterThan(4 * 60_000);
    });

    it("does not read a clock set back as a recent write", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      await savedAndIdle();
      vi.setSystemTime(Date.now() - 2 * 60 * 60_000);
      expect(await pass()).toBe(true);
    });
  });

  it("writes nothing for a document that is no longer open, skip or not", async () => {
    expect(await pass({ stillOpen: () => false })).toBe(false);
    await savedAndIdle();
    edit();
    expect(await pass({ stillOpen: () => false })).toBe(false);
  });

  it("a failed write is not remembered as current", async () => {
    await savedAndIdle();
    edit();
    await fs.rm(SESSION_DIR, { recursive: true, force: true });
    await fs.writeFile(SESSION_DIR, "not a directory");
    await expect(pass()).rejects.toThrow();
    await fs.rm(SESSION_DIR);
    await fs.mkdir(SESSION_DIR, { recursive: true });
    expect(await pass()).toBe(true);
  });
});
