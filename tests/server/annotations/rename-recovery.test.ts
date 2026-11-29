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

  it("does NOT unlink the old envelope when the store feature is disabled (TANDEM_ANNOTATION_STORE=off)", async () => {
    // Feature-off makes queueWrite/flush inert no-ops AND annotationFileExists
    // short-circuit to false (so recovery is entered). Without a feature-flag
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
