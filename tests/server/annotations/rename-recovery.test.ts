/**
 * Tests for rename recovery (#313) and the cross-cutting tombstone-survives-
 * rename failure mode shared with #318.
 *
 * Real Y.Doc instances + a real DocStore backed by a per-test tempdir via
 * `TANDEM_APP_DATA_DIR`. The recovery path runs over actual on-disk envelopes.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(import("../../../src/server/notifications.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, pushNotification: vi.fn() };
});

import { contentHash, docHash } from "../../../src/server/annotations/doc-hash.js";
import { recoverRenamedEnvelope } from "../../../src/server/annotations/rename-recovery.js";
import { type AnnotationDocV1, SCHEMA_VERSION } from "../../../src/server/annotations/schema.js";
import {
  createStore,
  resetForTesting as resetStoreForTesting,
} from "../../../src/server/annotations/store.js";
import {
  getTombstones,
  loadAndMerge,
  resetForTesting as resetSyncForTesting,
} from "../../../src/server/annotations/sync.js";
import { setWriteRetryForTesting } from "../../../src/server/annotations/write-retry.js";
import { wireAnnotationStore } from "../../../src/server/documents/annotation-wiring.js";
import { clearFileSyncContext } from "../../../src/server/events/queue.js";
import { extractText } from "../../../src/server/mcp/document-model.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../../src/shared/constants.js";
import { withInternal } from "../../../src/shared/origins.js";
import { annRecord, replyRecord } from "../../helpers/annotation-fixtures.js";
import { useTmpAnnotationsEnvWithFlag } from "../../helpers/annotation-store-env.js";
import { makeDoc } from "../../helpers/ydoc-factory.js";

const env = useTmpAnnotationsEnvWithFlag("tandem-rename-recovery-");

function annotationsDir(): string {
  return path.join(env.tmpRoot, "annotations");
}

async function writeEnvelope(envelope: AnnotationDocV1): Promise<void> {
  const dir = annotationsDir();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${envelope.docHash}.json`), JSON.stringify(envelope), "utf-8");
}

async function readEnvelope(hash: string): Promise<AnnotationDocV1 | null> {
  try {
    const raw = await fs.readFile(path.join(annotationsDir(), `${hash}.json`), "utf-8");
    return JSON.parse(raw) as AnnotationDocV1;
  } catch {
    return null;
  }
}

function buildEnvelope(
  oldPath: string,
  text: string,
  overrides: Partial<AnnotationDocV1> = {},
): AnnotationDocV1 {
  return {
    schemaVersion: SCHEMA_VERSION,
    docHash: docHash(oldPath),
    meta: { filePath: oldPath, lastUpdated: Date.now(), contentHash: contentHash(text) },
    annotations: [annRecord({ rev: 2 })],
    tombstones: [],
    replies: [],
    ...overrides,
  };
}

/** The meta of the boot sweep's trimmed file: it carries the sweep's mark. */
function trimmedMeta(filePath: string, text: string): AnnotationDocV1["meta"] {
  return { filePath, lastUpdated: Date.now(), contentHash: contentHash(text), sweepTrimmed: true };
}

beforeEach(() => {
  resetStoreForTesting();
  resetSyncForTesting();
});

afterEach(() => {
  resetStoreForTesting();
  resetSyncForTesting();
});

describe("recoverRenamedEnvelope", () => {
  it("re-keys an orphaned envelope when content matches and the old path is gone", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    // Old path never created on disk → it's "gone" → rename signal present.
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    await writeEnvelope(buildEnvelope(oldPath, body));

    const newPath = path.join(env.tmpRoot, "new-name.md");
    const newHash = docHash(newPath);
    const doc = makeDoc(body);
    expect(contentHash(extractText(doc))).toBe(contentHash(body));

    const recovered = await recoverRenamedEnvelope(doc, newHash, newPath);
    expect(recovered).toBe(true);

    // New-hash envelope now exists; old-hash envelope unlinked.
    const newEnvelope = await readEnvelope(newHash);
    expect(newEnvelope).not.toBeNull();
    expect(newEnvelope?.annotations).toHaveLength(1);
    expect(newEnvelope?.meta.filePath).toBe(newPath);
    expect(await readEnvelope(docHash(oldPath))).toBeNull();

    // Annotations were injected into the Y.Doc.
    expect(doc.getMap(Y_MAP_ANNOTATIONS).size).toBe(1);
  });

  it("waits for a held envelope, also in a folder with one that can never be read", async () => {
    const body = "Words of a file that was renamed.";
    const oldPath = path.join(env.tmpRoot, "held-old.md");
    await writeEnvelope(buildEnvelope(oldPath, body));
    const held = path.join(annotationsDir(), `${docHash(oldPath)}.json`);
    const never = path.join(annotationsDir(), `${"0".repeat(64)}.json`);
    await fs.writeFile(never, "{}");
    const sleep = vi.fn(async () => {});
    setWriteRetryForTesting({ enabled: true, sleep });
    let holds = 0;
    const read = fs.readFile as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
      if (args[0] === never || (args[0] === held && holds-- > 0)) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return read(...args);
    }) as never);
    const open = (name: string, text: string) => {
      const file = path.join(env.tmpRoot, name);
      return recoverRenamedEnvelope(makeDoc(text), docHash(file), file);
    };
    try {
      expect(await open("other.md", "Another file.")).toBe(false);
      expect(sleep).toHaveBeenCalledTimes(3);
      holds = 1;
      expect(await open("held-new.md", body)).toBe(true);
      expect(sleep).toHaveBeenCalledTimes(4);
    } finally {
      spy.mockRestore();
      setWriteRetryForTesting(undefined);
    }
  });

  it("does NOT steal annotations when the old path still exists (copy, not rename)", async () => {
    const body = "Shared identical content across two files.";
    // Old path EXISTS on disk → copy semantics → must not steal.
    const oldPath = path.join(env.tmpRoot, "original.md");
    await fs.writeFile(oldPath, body, "utf-8");
    await writeEnvelope(buildEnvelope(oldPath, body));

    const newPath = path.join(env.tmpRoot, "copy.md");
    const newHash = docHash(newPath);
    const doc = makeDoc(body);

    const recovered = await recoverRenamedEnvelope(doc, newHash, newPath);
    expect(recovered).toBe(false);
    expect(await readEnvelope(newHash)).toBeNull(); // nothing re-keyed
    expect(await readEnvelope(docHash(oldPath))).not.toBeNull(); // original intact
    expect(doc.getMap(Y_MAP_ANNOTATIONS).size).toBe(0); // no injection
  });

  it.skipIf(process.platform === "win32")(
    "leaves an envelope whose old path goes through a link to a share",
    async () => {
      const body = "Words of a file in a linked folder.";
      const link = path.join(env.tmpRoot, "away");
      await fs.symlink("\\\\evil.example\\share", link);
      const oldPath = path.join(link, "old.md");
      await writeEnvelope(buildEnvelope(oldPath, body));
      const newPath = path.join(env.tmpRoot, "new.md");
      const access = vi.spyOn(fs, "access");
      try {
        expect(await recoverRenamedEnvelope(makeDoc(body), docHash(newPath), newPath)).toBe(false);
        expect(access).not.toHaveBeenCalledWith(oldPath);
      } finally {
        access.mockRestore();
      }
    },
  );

  it("does NOT unlink the old envelope when the store feature is disabled (TANDEM_ANNOTATION_STORE=off)", async () => {
    // Feature-off makes queueWrite/flush inert no-ops, and the open still
    // enters recovery. Without a feature-flag
    // guard, recovery would inject + unlink the old envelope with no durable
    // re-keyed copy — silent data loss. Recovery must bail before mutating.
    const body = "Content present in an orphaned envelope, store turned off.";
    const oldPath = path.join(env.tmpRoot, "renamed-while-off.md");
    await writeEnvelope(buildEnvelope(oldPath, body));

    const newPath = path.join(env.tmpRoot, "now-open.md");
    const newHash = docHash(newPath);
    const doc = makeDoc(body);

    process.env.TANDEM_ANNOTATION_STORE = "off";
    const recovered = await recoverRenamedEnvelope(doc, newHash, newPath);

    expect(recovered).toBe(false);
    // Old envelope still on disk (not unlinked), nothing re-keyed, no injection.
    expect(await readEnvelope(docHash(oldPath))).not.toBeNull();
    expect(await readEnvelope(newHash)).toBeNull();
    expect(doc.getMap(Y_MAP_ANNOTATIONS).size).toBe(0);
  });

  it("skips empty/whitespace documents (every new file collides on the empty hash)", async () => {
    const emptyDoc = makeDoc("");
    const newPath = path.join(env.tmpRoot, "fresh.md");
    const recovered = await recoverRenamedEnvelope(emptyDoc, docHash(newPath), newPath);
    expect(recovered).toBe(false);
  });

  it("unlinks by FILENAME, not the envelope's internal docHash (path-safe)", async () => {
    const body = "Envelope whose internal docHash disagrees with its filename.";
    const oldPath = path.join(env.tmpRoot, "diverged.md");
    const fileHash = docHash(oldPath);

    // Write the envelope at its real filename (`<fileHash>.json`) but with a
    // bogus, non-hex internal docHash (a path-traversal attempt). Recovery must
    // unlink the real filename and never touch the bogus path.
    const dir = annotationsDir();
    await fs.mkdir(dir, { recursive: true });
    const envelope = buildEnvelope(oldPath, body, { docHash: "../escaped" });
    await fs.writeFile(path.join(dir, `${fileHash}.json`), JSON.stringify(envelope), "utf-8");

    const newPath = path.join(env.tmpRoot, "diverged-renamed.md");
    const newHash = docHash(newPath);
    const doc = makeDoc(body);

    const recovered = await recoverRenamedEnvelope(doc, newHash, newPath);
    expect(recovered).toBe(true);

    // Re-keyed to the new hash; the real source file (by filename) was removed.
    expect(await readEnvelope(newHash)).not.toBeNull();
    expect(await readEnvelope(fileHash)).toBeNull();
    // No stray file escaped the annotations dir.
    expect(await readEnvelope("../escaped")).toBeNull();
  });

  it("refuses to re-key on an ambiguous (non-unique) content-hash match", async () => {
    const body = "Two orphaned envelopes, identical bodies.";
    const oldA = path.join(env.tmpRoot, "gone-a.md");
    const oldB = path.join(env.tmpRoot, "gone-b.md");
    await writeEnvelope(buildEnvelope(oldA, body));
    await writeEnvelope(buildEnvelope(oldB, body));

    const newPath = path.join(env.tmpRoot, "renamed.md");
    const doc = makeDoc(body);
    const recovered = await recoverRenamedEnvelope(doc, docHash(newPath), newPath);
    expect(recovered).toBe(false);
  });

  it("rename with a pending tombstone + reply: deletion still sticks and reply survives after reopen", async () => {
    const body = "Document body that survives the rename intact.";
    const oldPath = path.join(env.tmpRoot, "before-rename.md");

    // Envelope carries: one alive annotation (ann_keep), a tombstone for a
    // deleted annotation (ann_dead @ rev 3), and a reply to the alive one.
    const envelope = buildEnvelope(oldPath, body, {
      annotations: [annRecord({ id: "ann_keep", rev: 1 })],
      tombstones: [{ id: "ann_dead", rev: 3, deletedAt: Date.now() }],
      replies: [replyRecord({ id: "rep_1", annotationId: "ann_keep", rev: 1 })],
    });
    await writeEnvelope(envelope);

    const newPath = path.join(env.tmpRoot, "after-rename.md");
    const newHash = docHash(newPath);
    const doc = makeDoc(body);

    // Simulate a stale tab having re-added the deleted annotation BEFORE merge
    // — recovery + loadAndMerge must re-bury it via the tombstone.
    doc.getMap(Y_MAP_ANNOTATIONS).set("ann_dead", annRecord({ id: "ann_dead", rev: 2 }));

    const recovered = await recoverRenamedEnvelope(doc, newHash, newPath);
    expect(recovered).toBe(true);

    // Tombstone was seeded under the NEW hash.
    expect(getTombstones(newHash).find((s) => s.id === "ann_dead")?.rev).toBe(3);

    // loadAndMerge applies the tombstone (rev 3 > resurrected rev 2) → deleted.
    const store = createStore(newHash, { filePath: newPath });
    await loadAndMerge({ ydoc: doc, store, docHash: newHash, meta: { filePath: newPath } });

    const annMap = doc.getMap(Y_MAP_ANNOTATIONS);
    const repMap = doc.getMap(Y_MAP_ANNOTATION_REPLIES);
    expect(annMap.has("ann_dead")).toBe(false); // deletion stuck through rename
    expect(annMap.has("ann_keep")).toBe(true); // alive annotation survived
    expect(repMap.has("rep_1")).toBe(true); // reply survived

    // Tombstone persisted to the new-hash envelope on disk.
    await store.flush();
    const persisted = await readEnvelope(newHash);
    expect(persisted?.tombstones.find((t) => t.id === "ann_dead")?.rev).toBe(3);
  });
});

describe("recoverRenamedEnvelope — partially-readable source (#1791)", () => {
  it("does NOT recover an envelope holding a row this build cannot read", async () => {
    // Since #1791(a) such an envelope parses `ok` with a PARTIAL doc. Recovery
    // re-keys it under the new hash, flushes it, then unlinks the source — so
    // recovering one would durably delete the unreadable row.
    const body = "Renamed while carrying a future annotation type.";
    const oldPath = path.join(env.tmpRoot, "partial-old.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, {
        annotations: [
          annRecord({ id: "ann_alive", rev: 2 }),
          { ...annRecord({ id: "ann_future", rev: 2 }), type: "suggestion" } as never,
        ],
      }),
    );

    const newPath = path.join(env.tmpRoot, "partial-new.md");
    const newHash = docHash(newPath);
    const doc = makeDoc(body);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const recovered = await recoverRenamedEnvelope(doc, newHash, newPath);
    errorSpy.mockRestore();

    expect(recovered).toBe(false);
    expect(await readEnvelope(newHash)).toBeNull();
    expect(await readEnvelope(docHash(oldPath))).not.toBeNull();
    expect(doc.getMap(Y_MAP_ANNOTATIONS).size).toBe(0);
    // The skipped source is an orphan the 30-day GC will unlink, so a
    // `.partial.` copy — a shape no sweeper matches — must hold the rows.
    const copies = (await fs.readdir(annotationsDir())).filter((f) =>
      f.startsWith(`${docHash(oldPath)}.json.partial.`),
    );
    expect(copies).toHaveLength(1);
    const parked = await fs.readFile(path.join(annotationsDir(), copies[0] as string), "utf-8");
    expect(parked).toContain("ann_future");
  });
});

describe("recoverRenamedEnvelope — key identity (#2524)", () => {
  it("never writes a doubtful row over a live record that wins on rev", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    // Old format: X's row carries another record's body at the same timestamp
    // and a different snapshot, rev 1. The routing keeps it on X because the
    // live copy (rev 3) would win, so the injection must not overwrite it.
    const foreign = annRecord({ id: "X", content: "foreign", textSnapshot: "brown", rev: 1 });
    await writeEnvelope(buildEnvelope(oldPath, body, { annotations: [foreign] }));
    const doc = makeDoc(body);
    const liveX = annRecord({ id: "X", content: "live X", textSnapshot: "quick", rev: 3 });
    withInternal(doc, () => doc.getMap(Y_MAP_ANNOTATIONS).set("X", liveX));

    const newPath = path.join(env.tmpRoot, "new-name.md");
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

    expect(doc.getMap(Y_MAP_ANNOTATIONS).get("X")).toMatchObject({ content: "live X", rev: 3 });
  });

  it("still injects a row onto an empty key or over an older live copy", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, {
        annotations: [
          annRecord({ id: "A", content: "A file", rev: 4 }),
          annRecord({ id: "B", content: "B file", timestamp: 1_700_000_900_000, rev: 2 }),
        ],
      }),
    );
    const doc = makeDoc(body);
    withInternal(doc, () =>
      doc.getMap(Y_MAP_ANNOTATIONS).set("A", annRecord({ id: "A", content: "A live", rev: 1 })),
    );

    const newPath = path.join(env.tmpRoot, "new-name.md");
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    expect(map.get("A")).toMatchObject({ content: "A file", rev: 4 });
    expect(map.get("B")).toMatchObject({ content: "B file" });
  });
});

describe("recoverRenamedEnvelope — a row-less trimmed file (#2009)", () => {
  // The boot sweep cuts a stale envelope down to its deterministic tombstones
  // and keeps it, even when its document was deleted from disk.
  const STONE = { id: "tutorial-comment-1", rev: 2, deletedAt: 1_700_000_000_000 };

  function trimmedEnvelope(filePath: string, text: string): AnnotationDocV1 {
    return buildEnvelope(filePath, text, {
      meta: trimmedMeta(filePath, text),
      annotations: [],
      tombstones: [STONE],
    });
  }

  it("recovers a document renamed onto a path that holds only a trimmed file", async () => {
    const body = "Q's body, renamed onto P after P's own document was deleted.";
    const pathP = path.join(env.tmpRoot, "p.md");
    const pathQ = path.join(env.tmpRoot, "q.md"); // gone: renamed to P
    await writeEnvelope(trimmedEnvelope(pathP, "P's old body, long deleted."));
    await writeEnvelope(
      buildEnvelope(pathQ, body, { annotations: [annRecord({ id: "ann_q", rev: 1 })] }),
    );
    await fs.writeFile(pathP, body, "utf-8");

    const doc = makeDoc(body);
    const id = "doc-p";
    try {
      expect((await wireAnnotationStore(id, doc, pathP, { allowRecovery: true })).wired).toBe(true);
      expect(doc.getMap(Y_MAP_ANNOTATIONS).has("ann_q"), "Q's annotation followed it").toBe(true);
    } finally {
      clearFileSyncContext(id);
    }
    const persisted = await readEnvelope(docHash(pathP));
    expect(persisted?.annotations.map((a) => a.id)).toEqual(["ann_q"]);
    // P's deletion record is kept beside Q's rows.
    expect(persisted?.tombstones).toEqual([STONE]);
    expect(await readEnvelope(docHash(pathQ))).toBeNull();
  });

  it("drops a recovered row the target's tombstone beats, and keeps one that beats it", async () => {
    const body = "A body whose rows meet the target's tombstones.";
    const pathP = path.join(env.tmpRoot, "p2.md");
    const pathQ = path.join(env.tmpRoot, "q2.md");
    await writeEnvelope(
      buildEnvelope(pathP, "old", {
        meta: trimmedMeta(pathP, "old"),
        annotations: [],
        tombstones: [STONE, { id: "tutorial-comment-2", rev: 2, deletedAt: 1 }],
      }),
    );
    await writeEnvelope(
      buildEnvelope(pathQ, body, {
        annotations: [
          annRecord({ id: "tutorial-comment-1", rev: 1 }), // loses to rev 2
          annRecord({ id: "tutorial-comment-2", rev: 2 }), // ties: alive
          annRecord({ id: "ann_q", rev: 0 }),
        ],
      }),
    );

    const doc = makeDoc(body);
    expect(await recoverRenamedEnvelope(doc, docHash(pathP), pathP)).toBe(true);
    const annMap = doc.getMap(Y_MAP_ANNOTATIONS);
    expect([...annMap.keys()].sort()).toEqual(["ann_q", "tutorial-comment-2"]);
    const persisted = await readEnvelope(docHash(pathP));
    expect(persisted?.annotations.map((a) => a.id).sort()).toEqual(["ann_q", "tutorial-comment-2"]);
    expect(persisted?.tombstones.map((t) => t.id).sort()).toEqual([
      "tutorial-comment-1",
      "tutorial-comment-2",
    ]);
  });

  it("never recovers over a target that holds rows", async () => {
    const body = "A body matched by an orphan, at a path with live rows.";
    const pathP = path.join(env.tmpRoot, "p3.md");
    const pathQ = path.join(env.tmpRoot, "q3.md");
    const live = buildEnvelope(pathP, "old", { annotations: [annRecord({ id: "ann_p" })] });
    await writeEnvelope(live);
    await writeEnvelope(buildEnvelope(pathQ, body));

    expect(await recoverRenamedEnvelope(makeDoc(body), docHash(pathP), pathP)).toBe(false);
    expect(await readEnvelope(docHash(pathP))).toEqual(live);
    expect(await readEnvelope(docHash(pathQ))).not.toBeNull();
  });

  it("a row-less candidate never makes a candidate with rows ambiguous", async () => {
    const body = "Two orphans share this body: one trimmed, one with rows.";
    const trimmedOld = path.join(env.tmpRoot, "deleted-copy.md");
    const realOld = path.join(env.tmpRoot, "renamed-away.md");
    await writeEnvelope(trimmedEnvelope(trimmedOld, body));
    await writeEnvelope(
      buildEnvelope(realOld, body, { annotations: [annRecord({ id: "ann_real", rev: 1 })] }),
    );

    const newPath = path.join(env.tmpRoot, "renamed-here.md");
    const doc = makeDoc(body);
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);
    expect(doc.getMap(Y_MAP_ANNOTATIONS).has("ann_real")).toBe(true);
    expect(await readEnvelope(docHash(realOld))).toBeNull();
    // The trimmed file is left where it is.
    expect(await readEnvelope(docHash(trimmedOld))).not.toBeNull();
  });

  it("still recovers a lone row-less candidate, carrying its tombstones", async () => {
    const body = "Only a trimmed orphan matches this body.";
    const oldPath = path.join(env.tmpRoot, "trimmed-gone.md");
    await writeEnvelope(trimmedEnvelope(oldPath, body));

    const newPath = path.join(env.tmpRoot, "trimmed-here.md");
    expect(await recoverRenamedEnvelope(makeDoc(body), docHash(newPath), newPath)).toBe(true);
    expect((await readEnvelope(docHash(newPath)))?.tombstones).toEqual([STONE]);
  });
});

describe("recoverRenamedEnvelope — only a sweep-trimmed target counts as vacant (#2009)", () => {
  // a.md and b.md hold identical text. The user annotated a.md, deleted every
  // annotation in b.md, then deleted a.md from disk. b.md's envelope is
  // row-less, but it is a live document's, not the boot sweep's trim: b.md
  // must not receive a.md's annotations, and a.md's file must stay.
  const body = "Identical text in a.md and b.md.";

  async function setUp(bStones: AnnotationDocV1["tombstones"]) {
    const pathA = path.join(env.tmpRoot, "a.md"); // deleted from disk
    const pathB = path.join(env.tmpRoot, "b.md");
    await fs.writeFile(pathB, body, "utf-8");
    await writeEnvelope(
      buildEnvelope(pathA, body, { annotations: [annRecord({ id: "ann_a", rev: 1 })] }),
    );
    const b = buildEnvelope(pathB, body, { annotations: [], tombstones: bStones });
    await writeEnvelope(b);
    return { pathA, pathB, b };
  }

  it("a live document whose user deleted every annotation does not take another file's", async () => {
    const { pathA, pathB, b } = await setUp([{ id: "ann_x", rev: 2, deletedAt: 1 }]);
    const doc = makeDoc(body);
    const id = "doc-b";
    try {
      expect((await wireAnnotationStore(id, doc, pathB, { allowRecovery: true })).wired).toBe(true);
      expect(doc.getMap(Y_MAP_ANNOTATIONS).has("ann_a")).toBe(false);
    } finally {
      clearFileSyncContext(id);
    }
    expect((await readEnvelope(docHash(pathB)))?.annotations).toEqual(b.annotations);
    expect(await readEnvelope(docHash(pathA))).not.toBeNull();
  });

  it("an empty envelope (compaction left no tombstones) is not vacant either", async () => {
    const { pathA, pathB } = await setUp([]);
    expect(await recoverRenamedEnvelope(makeDoc(body), docHash(pathB), pathB)).toBe(false);
    expect(await readEnvelope(docHash(pathA))).not.toBeNull();
  });

  it("a row-less file mixing a deterministic and a random tombstone is not vacant", async () => {
    const { pathA, pathB } = await setUp([
      { id: "tutorial-comment-1", rev: 2, deletedAt: 1 },
      { id: "ann_x", rev: 2, deletedAt: 1 },
    ]);
    expect(await recoverRenamedEnvelope(makeDoc(body), docHash(pathB), pathB)).toBe(false);
    expect(await readEnvelope(docHash(pathA))).not.toBeNull();
  });
});

describe("recoverRenamedEnvelope — review 6101401480 (#2009)", () => {
  const IMPORT_ID = "import-0123456789ab";

  it("a live file whose user deleted every imported comment is not vacant: an orphan copy's rows stay out", async () => {
    // report.md: the user deleted all its imported comments, so
    // its live envelope is row-less with only `import-<hash>` tombstones and no
    // sweep marker. A copy of the same text at a path now deleted from disk
    // still has an envelope with rows, one of them the same imported comment
    // at a rev the tombstone does not beat.
    const body = "The text of report.md and of its deleted copy.";
    const pathR = path.join(env.tmpRoot, "report.md");
    const pathCopy = path.join(env.tmpRoot, "report-copy.md"); // gone
    await fs.writeFile(pathR, body, "utf-8");
    const live = buildEnvelope(pathR, body, {
      annotations: [],
      tombstones: [{ id: IMPORT_ID, rev: 2, deletedAt: Date.now() }],
    });
    await writeEnvelope(live);
    await writeEnvelope(
      buildEnvelope(pathCopy, body, {
        annotations: [annRecord({ id: IMPORT_ID, rev: 3 }), annRecord({ id: "ann_c", rev: 1 })],
      }),
    );

    const doc = makeDoc(body);
    const id = "doc-report";
    try {
      expect((await wireAnnotationStore(id, doc, pathR, { allowRecovery: true })).wired).toBe(true);
      const map = doc.getMap(Y_MAP_ANNOTATIONS);
      expect(map.has(IMPORT_ID), "the deleted imported comment stays deleted").toBe(false);
      expect(map.has("ann_c")).toBe(false);
    } finally {
      clearFileSyncContext(id);
    }
    expect(await readEnvelope(docHash(pathR))).toEqual(live);
    expect(await readEnvelope(docHash(pathCopy))).not.toBeNull();
  });

  it("a row-less candidate that is not the sweep's trim keeps the match ambiguous (a.md/b.md/c.md)", async () => {
    // a.md was copied to b.md. The user deleted every annotation in b.md, then
    // deleted a.md and renamed b.md to c.md. Both envelopes match c.md's text
    // and both old paths are gone: recovery cannot tell which is c.md's.
    const body = "Text shared by a.md and its copy b.md, now c.md.";
    const pathA = path.join(env.tmpRoot, "abc-a.md");
    const pathB = path.join(env.tmpRoot, "abc-b.md");
    const pathC = path.join(env.tmpRoot, "abc-c.md");
    await writeEnvelope(
      buildEnvelope(pathA, body, { annotations: [annRecord({ id: "ann_a", rev: 1 })] }),
    );
    await writeEnvelope(
      buildEnvelope(pathB, body, {
        annotations: [],
        tombstones: [{ id: "ann_b", rev: 2, deletedAt: Date.now() }],
      }),
    );

    const doc = makeDoc(body);
    expect(await recoverRenamedEnvelope(doc, docHash(pathC), pathC)).toBe(false);
    expect(doc.getMap(Y_MAP_ANNOTATIONS).size).toBe(0);
    expect(await readEnvelope(docHash(pathC))).toBeNull();
    expect(await readEnvelope(docHash(pathA))).not.toBeNull();
    expect(await readEnvelope(docHash(pathB))).not.toBeNull();
  });

  it("bails, leaving the old envelope, when writes for the current hash are disabled", async () => {
    const body = "An orphan matched while this document's writes are disabled.";
    const oldPath = path.join(env.tmpRoot, "was-here.md");
    await writeEnvelope(buildEnvelope(oldPath, body));
    const newPath = path.join(env.tmpRoot, "now-here.md");
    const newHash = docHash(newPath);

    // Three consecutive failed writes disable the hash until restart.
    const store = createStore(newHash, { filePath: newPath });
    const writeSpy = vi
      .spyOn(fs, "writeFile")
      .mockRejectedValue(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
    try {
      for (let i = 0; i < 3; i++) {
        store.queueWrite(() => buildEnvelope(newPath, body, { docHash: newHash }));
        await expect(store.flush()).rejects.toThrow();
      }
    } finally {
      writeSpy.mockRestore();
    }
    expect(store.isDisabled(newHash)).toBe(true);

    const doc = makeDoc(body);
    expect(await recoverRenamedEnvelope(doc, newHash, newPath)).toBe(false);
    expect(await readEnvelope(docHash(oldPath)), "the only copy is kept").not.toBeNull();
    expect(await readEnvelope(newHash)).toBeNull();
    expect(doc.getMap(Y_MAP_ANNOTATIONS).size).toBe(0);
  });

  it("drops the replies of a row a tombstone beats", async () => {
    const body = "A body whose seed row loses to the target's tombstone.";
    const pathP = path.join(env.tmpRoot, "rp.md");
    const pathQ = path.join(env.tmpRoot, "rq.md");
    await writeEnvelope(
      buildEnvelope(pathP, "old", {
        meta: trimmedMeta(pathP, "old"),
        annotations: [],
        tombstones: [{ id: "tutorial-comment-1", rev: 2, deletedAt: 1 }],
      }),
    );
    await writeEnvelope(
      buildEnvelope(pathQ, body, {
        annotations: [
          annRecord({ id: "tutorial-comment-1", rev: 1 }),
          annRecord({ id: "ann_q", rev: 1 }),
        ],
        replies: [
          replyRecord({ id: "rep_seed", annotationId: "tutorial-comment-1" }),
          replyRecord({ id: "rep_q", annotationId: "ann_q" }),
        ],
      }),
    );

    const doc = makeDoc(body);
    expect(await recoverRenamedEnvelope(doc, docHash(pathP), pathP)).toBe(true);
    expect([...doc.getMap(Y_MAP_ANNOTATION_REPLIES).keys()]).toEqual(["rep_q"]);
    const persisted = await readEnvelope(docHash(pathP));
    expect(persisted?.replies.map((r) => r.id)).toEqual(["rep_q"]);
  });

  it("the recovered envelope does not carry the sweep marker", async () => {
    const body = "A lone trimmed orphan, recovered onto a live document.";
    const oldPath = path.join(env.tmpRoot, "marked-gone.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, {
        meta: trimmedMeta(oldPath, body),
        annotations: [],
        tombstones: [{ id: "tutorial-comment-1", rev: 2, deletedAt: 1 }],
      }),
    );
    const newPath = path.join(env.tmpRoot, "marked-here.md");
    expect(await recoverRenamedEnvelope(makeDoc(body), docHash(newPath), newPath)).toBe(true);
    expect((await readEnvelope(docHash(newPath)))?.meta).not.toHaveProperty("sweepTrimmed");
  });
});

describe("recoverRenamedEnvelope — sticky private on a raw live reply (#2594)", () => {
  // The live reply is a bare `map.get`, never sanitized, so a forged non-boolean
  // `private` must still count as private when the recovered copy is not.
  it.each(["true", 1, null])(
    "keeps a reply private when the live copy's private is %j",
    async (value) => {
      const body = "The quick brown fox jumps over the lazy dog.";
      const oldPath = path.join(env.tmpRoot, "old-name.md");
      await writeEnvelope(
        buildEnvelope(oldPath, body, { replies: [replyRecord({ text: "file", rev: 4 })] }),
      );
      const doc = makeDoc(body);
      withInternal(doc, () =>
        doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("rep_1", {
          ...replyRecord({ text: "live", rev: 1 }),
          private: value,
        }),
      );

      const newPath = path.join(env.tmpRoot, "new-name.md");
      expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

      expect(doc.getMap(Y_MAP_ANNOTATION_REPLIES).get("rep_1")).toMatchObject({
        text: "file",
        private: true,
        rev: 5,
      });
    },
  );

  // #2626 review: replies follow the annotation loop's `pickWinner` rule, so a
  // newer live edit is not overwritten by the older envelope copy.
  it("keeps a live reply that wins on rev", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, { replies: [replyRecord({ text: "old", rev: 4 })] }),
    );
    const doc = makeDoc(body);
    withInternal(doc, () =>
      doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("rep_1", replyRecord({ text: "edited", rev: 9 })),
    );

    const newPath = path.join(env.tmpRoot, "new-name.md");
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

    expect(doc.getMap(Y_MAP_ANNOTATION_REPLIES).get("rep_1")).toMatchObject({
      text: "edited",
      rev: 9,
    });
  });

  // #2626 third review: sticky private is applied by recovery itself, not left
  // to the next loadAndMerge (whose fast path skips the merge on an unreadable
  // file), and a live copy that fails the schema never "wins".
  it("stamps a winning live reply private when the recovered copy is", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, {
        replies: [replyRecord({ text: "old", rev: 4, private: true })],
      }),
    );
    const doc = makeDoc(body);
    withInternal(doc, () =>
      doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("rep_1", replyRecord({ text: "edited", rev: 9 })),
    );

    const newPath = path.join(env.tmpRoot, "new-name.md");
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

    expect(doc.getMap(Y_MAP_ANNOTATION_REPLIES).get("rep_1")).toMatchObject({
      text: "edited",
      private: true,
      rev: 10,
    });
  });

  it("writes the recovered reply over a higher-rev live copy that fails the schema", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, { replies: [replyRecord({ text: "file", rev: 4 })] }),
    );
    const doc = makeDoc(body);
    withInternal(doc, () =>
      doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("rep_1", {
        ...replyRecord({ text: "corrupt", rev: 9 }),
        timestamp: "x",
      }),
    );

    const newPath = path.join(env.tmpRoot, "new-name.md");
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

    expect(doc.getMap(Y_MAP_ANNOTATION_REPLIES).get("rep_1")).toMatchObject({
      text: "file",
      rev: 4,
    });
  });

  // #2626 fourth review: the live copy is judged by `normalizeReply`, the read
  // every snapshot makes, which fills a missing `rev` with 0; the strict schema
  // alone would wrongly let the older envelope text overwrite this newer edit.
  it("keeps a newer live reply that has no rev", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, {
        replies: [replyRecord({ text: "old", rev: 0, editedAt: 100 })],
      }),
    );
    const doc = makeDoc(body);
    const { rev: _rev, ...noRev } = replyRecord({ text: "edited", editedAt: 200 });
    withInternal(doc, () => doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("rep_1", noRev));

    const newPath = path.join(env.tmpRoot, "new-name.md");
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

    expect(doc.getMap(Y_MAP_ANNOTATION_REPLIES).get("rep_1")).toMatchObject({ text: "edited" });
  });

  // The live value is untrusted. `null` pins the non-object path (master's
  // `live?.private` tolerated it; an intermediate version of #2626 threw on it,
  // which skipped the remaining replies and the tombstone seeding). A
  // non-numeric `rev` must not produce a NaN stamp that fails the next load.
  it("survives a null live reply and still injects the rest", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, {
        replies: [
          replyRecord({ id: "rep_1", text: "first", rev: 4 }),
          replyRecord({ id: "rep_2", text: "second", rev: 1 }),
        ],
      }),
    );
    const doc = makeDoc(body);
    withInternal(doc, () => doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("rep_1", null));

    const newPath = path.join(env.tmpRoot, "new-name.md");
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

    const map = doc.getMap(Y_MAP_ANNOTATION_REPLIES);
    expect(map.get("rep_1")).toMatchObject({ text: "first", rev: 4 });
    expect(map.get("rep_2")).toMatchObject({ text: "second" });
  });

  it("stamps a finite rev when the live copy's rev is not a number", async () => {
    const body = "The quick brown fox jumps over the lazy dog.";
    const oldPath = path.join(env.tmpRoot, "old-name.md");
    await writeEnvelope(
      buildEnvelope(oldPath, body, { replies: [replyRecord({ text: "file", rev: 4 })] }),
    );
    const doc = makeDoc(body);
    withInternal(doc, () =>
      doc.getMap(Y_MAP_ANNOTATION_REPLIES).set("rep_1", {
        ...replyRecord({ text: "live" }),
        private: "true",
        rev: "abc",
      }),
    );

    const newPath = path.join(env.tmpRoot, "new-name.md");
    expect(await recoverRenamedEnvelope(doc, docHash(newPath), newPath)).toBe(true);

    expect(doc.getMap(Y_MAP_ANNOTATION_REPLIES).get("rep_1")).toMatchObject({
      text: "file",
      private: true,
      rev: 5,
    });
  });
});
