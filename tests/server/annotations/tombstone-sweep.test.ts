/**
 * Tests for `cleanupStaleTombstones` (#318): compact tombstones from CLOSED
 * docs only, gated on the SESSION_MAX_AGE retention horizon, with an open-doc
 * guard so an open document's in-memory ledger is never contradicted by a disk
 * rewrite.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(import("../../../src/server/notifications.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, pushNotification: vi.fn() };
});

import { docHash } from "../../../src/server/annotations/doc-hash.js";
import {
  type AnnotationDocV1,
  isPartialParse,
  KEY_IDENTITY_FORMAT,
  parseAnnotationDoc,
  SCHEMA_VERSION,
} from "../../../src/server/annotations/schema.js";
import {
  acquireStoreLock,
  createStore,
  isStoreLockHeld,
  releaseStoreLock,
  resetForTesting as resetStoreForTesting,
} from "../../../src/server/annotations/store.js";
import { importAnnotationId, importReplyId } from "../../../src/server/file-io/docx-comments.js";
import {
  classifyStaleEnvelope,
  cleanupOrphanedAnnotationFiles,
  cleanupStaleTombstones,
  isDeterministicAnnotationId,
} from "../../../src/server/session/manager.js";
import { SESSION_MAX_AGE } from "../../../src/shared/constants.js";
import { generateAnnotationId, generateReplyId } from "../../../src/shared/utils.js";
import { annRecord, FILE_B, HASH_B, replyRecord } from "../../helpers/annotation-fixtures.js";
import { useTmpAnnotationsEnvWithFlag } from "../../helpers/annotation-store-env.js";

const env = useTmpAnnotationsEnvWithFlag("tandem-tombstone-sweep-");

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

const FILE = "/virtual/swept.md";
const HASH = docHash(FILE);
const NOW = Date.now();

function envelopeWithTombstones(
  hash: string,
  filePath: string,
  tombstones: AnnotationDocV1["tombstones"],
): AnnotationDocV1 {
  return {
    schemaVersion: SCHEMA_VERSION,
    docHash: hash,
    meta: { filePath, lastUpdated: NOW },
    annotations: [annRecord({ id: "ann_alive", rev: 1 })],
    tombstones,
    replies: [],
  };
}

beforeEach(() => {
  resetStoreForTesting();
});

afterEach(() => {
  resetStoreForTesting();
});

describe("cleanupStaleTombstones", () => {
  it("drops tombstones older than SESSION_MAX_AGE and keeps fresh ones", async () => {
    await writeEnvelope(
      envelopeWithTombstones(HASH, FILE, [
        { id: "stale", rev: 2, deletedAt: NOW - SESSION_MAX_AGE - 60_000 },
        { id: "fresh", rev: 2, deletedAt: NOW - 1_000 },
      ]),
    );

    const compacted = await cleanupStaleTombstones(new Set());
    expect(compacted).toBe(1);

    const envelope = await readEnvelope(HASH);
    expect(envelope?.tombstones.map((t) => t.id)).toEqual(["fresh"]);
    expect(envelope?.annotations).toHaveLength(1); // annotations untouched
  });

  it("respects the open-doc guard (never mutates an open doc's envelope)", async () => {
    await writeEnvelope(
      envelopeWithTombstones(HASH, FILE, [
        { id: "stale", rev: 2, deletedAt: NOW - SESSION_MAX_AGE - 60_000 },
      ]),
    );

    // Mark this doc's hash as open → sweep must skip it.
    const compacted = await cleanupStaleTombstones(new Set([HASH]));
    expect(compacted).toBe(0);

    const envelope = await readEnvelope(HASH);
    expect(envelope?.tombstones.map((t) => t.id)).toEqual(["stale"]);
  });

  it("leaves envelopes with only fresh tombstones untouched (no rewrite)", async () => {
    await writeEnvelope(
      envelopeWithTombstones(HASH, FILE, [{ id: "fresh", rev: 2, deletedAt: NOW - 1_000 }]),
    );

    const compacted = await cleanupStaleTombstones(new Set());
    expect(compacted).toBe(0);

    const envelope = await readEnvelope(HASH);
    expect(envelope?.tombstones.map((t) => t.id)).toEqual(["fresh"]);
  });

  it("is a no-op when there are no annotation files", async () => {
    const compacted = await cleanupStaleTombstones(new Set());
    expect(compacted).toBe(0);
  });
});

describe("cleanupStaleTombstones — partially-readable envelope (#1791)", () => {
  it("leaves a partially-tolerated envelope byte-for-byte untouched", async () => {
    // Since #1791(a) an envelope with one unreadable row parses `ok` with a
    // PARTIAL doc. `cleanupStaleTombstones` rebuilds and flushes the whole
    // envelope, so rewriting one would durably delete the unreadable row.
    const dir = annotationsDir();
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(dir, `${HASH}.json`);
    const envelope = {
      ...envelopeWithTombstones(HASH, FILE, [
        { id: "stale", rev: 2, deletedAt: NOW - SESSION_MAX_AGE - 60_000 },
      ]),
      annotations: [
        annRecord({ id: "ann_alive", rev: 1 }),
        { ...annRecord({ id: "ann_future", rev: 1 }), type: "suggestion" },
      ],
    };
    const bytes = JSON.stringify(envelope);
    await fs.writeFile(target, bytes, "utf-8");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const compacted = await cleanupStaleTombstones(new Set());
    errorSpy.mockRestore();

    expect(compacted).toBe(0);
    expect(await fs.readFile(target, "utf-8")).toBe(bytes);
  });
});

describe("cleanupStaleTombstones — deterministic ids survive compaction (#2009)", () => {
  const STALE = NOW - SESSION_MAX_AGE - 60_000;
  const IMPORT_ID = importAnnotationId("1", 0, 5, "body");
  const IMPORT_REPLY_ID = importReplyId("1", "2", "reply body");

  it("keeps stale tutorial-/import- tombstones and still drops a stale random id", async () => {
    await writeEnvelope(
      envelopeWithTombstones(HASH, FILE, [
        { id: "tutorial-comment-1", rev: 3, deletedAt: STALE },
        { id: IMPORT_ID, rev: 4, deletedAt: STALE - 1 },
        { id: IMPORT_REPLY_ID, rev: 5, deletedAt: STALE - 2 },
        { id: "ann_x", rev: 2, deletedAt: STALE },
      ]),
    );

    const compacted = await cleanupStaleTombstones(new Set());
    expect(compacted).toBe(1);

    const envelope = await readEnvelope(HASH);
    expect(envelope?.tombstones).toEqual([
      { id: "tutorial-comment-1", rev: 3, deletedAt: STALE },
      { id: IMPORT_ID, rev: 4, deletedAt: STALE - 1 },
      { id: IMPORT_REPLY_ID, rev: 5, deletedAt: STALE - 2 },
    ]);
  });

  it("does not rewrite an envelope whose only stale tombstones are exempt", async () => {
    await writeEnvelope(
      envelopeWithTombstones(HASH, FILE, [
        { id: "tutorial-highlight-1", rev: 2, deletedAt: STALE },
        { id: IMPORT_ID, rev: 2, deletedAt: STALE },
      ]),
    );
    const target = path.join(annotationsDir(), `${HASH}.json`);
    const before = await fs.readFile(target, "utf-8");

    expect(await cleanupStaleTombstones(new Set())).toBe(0);
    expect(await fs.readFile(target, "utf-8")).toBe(before);
  });

  it("anchors on the prefix: an id merely containing one is still compacted", async () => {
    await writeEnvelope(
      envelopeWithTombstones(HASH, FILE, [
        { id: "ann_tutorial-1", rev: 2, deletedAt: STALE },
        { id: "xtutorial-1", rev: 2, deletedAt: STALE },
        { id: "rpl_import-1", rev: 2, deletedAt: STALE },
      ]),
    );

    expect(await cleanupStaleTombstones(new Set())).toBe(1);
    expect((await readEnvelope(HASH))?.tombstones).toEqual([]);
  });

  it("matches the real deterministic generators and never a random one", () => {
    // Pinned against the producers, so a prefix rename on either side fails
    // here rather than silently making those tombstones compactable again —
    // or making every random tombstone immortal.
    expect(isDeterministicAnnotationId(IMPORT_ID)).toBe(true);
    expect(isDeterministicAnnotationId(IMPORT_REPLY_ID)).toBe(true);
    expect(isDeterministicAnnotationId("tutorial-note-1")).toBe(true);
    expect(isDeterministicAnnotationId(generateAnnotationId())).toBe(false);
    expect(isDeterministicAnnotationId(generateReplyId())).toBe(false);
    // The pre-#337 timestamped import id shares the prefix but was never
    // re-minted, so its tombstone must stay compactable.
    expect(isDeterministicAnnotationId("import-3-1713312000000")).toBe(false);
  });
});

describe("cleanupOrphanedAnnotationFiles — deterministic tombstones outlive the envelope (#2009)", () => {
  const STALE = NOW - SESSION_MAX_AGE - 60_000;
  const IMPORT_ID = importAnnotationId("1", 0, 5, "body");
  const TUTORIAL_STONE = { id: "tutorial-comment-1", rev: 2, deletedAt: STALE };
  const IMPORT_STONE = { id: IMPORT_ID, rev: 3, deletedAt: STALE };
  const RANDOM_STONE = { id: "ann_x", rev: 1, deletedAt: STALE };

  function target(file = `${HASH}.json`): string {
    return path.join(annotationsDir(), file);
  }

  /** Write raw bytes and age the file past the horizon. */
  async function writeStale(bytes: string, file = `${HASH}.json`): Promise<void> {
    await fs.mkdir(annotationsDir(), { recursive: true });
    await fs.writeFile(target(file), bytes, "utf-8");
    const old = new Date(STALE);
    await fs.utimes(target(file), old, old);
  }

  async function exists(file = `${HASH}.json`): Promise<boolean> {
    return fs.access(target(file)).then(
      () => true,
      () => false,
    );
  }

  beforeEach(async () => {
    // The rewrite moves files outside the store's own writer, so it needs the
    // lock, as it has at boot.
    expect(await acquireStoreLock()).toBe("locked");
  });

  afterEach(async () => {
    await releaseStoreLock();
  });

  it("trims a stale envelope to its deterministic tombstones (#2009)", async () => {
    await writeStale(
      JSON.stringify({
        ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE, IMPORT_STONE, RANDOM_STONE]),
        meta: {
          filePath: FILE,
          lastUpdated: NOW,
          keyIdentity: KEY_IDENTITY_FORMAT,
          threadAnswersTrusted: true,
          extra: "x",
        },
        replies: [replyRecord({ annotationId: "ann_alive" })],
        topLevelExtra: { a: 1 },
      }),
    );

    const result = await cleanupOrphanedAnnotationFiles();
    expect(result).toEqual({ cleaned: 0, trimmed: 1, kept: 0, raced: 0, failed: 0 });
    expect(await exists()).toBe(true);

    const raw = await fs.readFile(target(), "utf-8");
    const parsed = parseAnnotationDoc(raw);
    if (!parsed.ok) throw new Error("trimmed envelope must parse");
    expect(isPartialParse(parsed)).toBe(false);
    expect(JSON.parse(raw)).toEqual({
      schemaVersion: SCHEMA_VERSION,
      docHash: HASH,
      // Only the four keys a cut-down file can vouch for: the trust marker
      // vouched for reply rows that are gone.
      meta: { filePath: FILE, lastUpdated: NOW, keyIdentity: KEY_IDENTITY_FORMAT },
      annotations: [],
      tombstones: [TUTORIAL_STONE, IMPORT_STONE],
      replies: [],
    });

    const loaded = await createStore(HASH, { filePath: FILE }).load();
    expect(loaded.tombstones).toEqual([TUTORIAL_STONE, IMPORT_STONE]);
  });

  it("leaves an already-trimmed envelope byte-for-byte alone on the next boot", async () => {
    await writeStale(
      JSON.stringify({
        ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE]),
        meta: { filePath: FILE, lastUpdated: NOW, keyIdentity: KEY_IDENTITY_FORMAT },
      }),
    );
    expect((await cleanupOrphanedAnnotationFiles()).trimmed).toBe(1);

    // Age it again, as 30 untouched days would.
    const bytes = await fs.readFile(target(), "utf-8");
    await writeStale(bytes);
    const before = (await fs.stat(target())).mtimeMs;

    expect(await cleanupOrphanedAnnotationFiles()).toEqual({
      cleaned: 0,
      trimmed: 0,
      kept: 1,
      raced: 0,
      failed: 0,
    });
    expect(await fs.readFile(target(), "utf-8")).toBe(bytes);
    expect((await fs.stat(target())).mtimeMs).toBe(before);
  });

  it("drops a tombstone whose seed was brought back at an equal or higher rev", async () => {
    // Replay tutorial re-mints a seed above its tombstone; the merge deletes a
    // row only when stone.rev > row.rev, so on a tie the row is alive too.
    await writeStale(
      JSON.stringify({
        ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE, { ...IMPORT_STONE, rev: 3 }]),
        meta: { filePath: FILE, lastUpdated: NOW, keyIdentity: KEY_IDENTITY_FORMAT },
        annotations: [
          annRecord({ id: "tutorial-comment-1", rev: 5 }),
          annRecord({ id: IMPORT_ID, rev: 3 }),
        ],
      }),
    );

    expect((await cleanupOrphanedAnnotationFiles()).cleaned).toBe(1);
    expect(await exists()).toBe(false);
  });

  it("keeps only the tombstone still in force when another seed was replayed", async () => {
    await writeStale(
      JSON.stringify({
        ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE, IMPORT_STONE]),
        meta: { filePath: FILE, lastUpdated: NOW, keyIdentity: KEY_IDENTITY_FORMAT },
        annotations: [annRecord({ id: "tutorial-comment-1", rev: 2 })],
      }),
    );

    expect((await cleanupOrphanedAnnotationFiles()).trimmed).toBe(1);
    expect((await readEnvelope(HASH))?.tombstones).toEqual([IMPORT_STONE]);
  });

  it("unlinks an old-format envelope with rows, whose row ids are not its keys", async () => {
    await writeStale(JSON.stringify(envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE])));
    // envelopeWithTombstones carries `ann_alive` and no keyIdentity marker.
    const raw = await fs.readFile(target(), "utf-8");
    expect(classifyStaleEnvelope(`${HASH}.json`, raw)).toBe("unlink");
  });

  it("unlinks a stale envelope holding only random-id tombstones", async () => {
    await writeStale(JSON.stringify(envelopeWithTombstones(HASH, FILE, [RANDOM_STONE])));
    expect((await cleanupOrphanedAnnotationFiles()).cleaned).toBe(1);
    expect(await exists()).toBe(false);
  });

  it("still unlinks a stale upload envelope, whatever it holds", async () => {
    const file = "upload_scratchpad.json";
    await writeStale(
      JSON.stringify({
        ...envelopeWithTombstones("upload_scratchpad", "upload://x/a.md", [IMPORT_STONE]),
        annotations: [],
      }),
      file,
    );
    expect((await cleanupOrphanedAnnotationFiles()).cleaned).toBe(1);
    expect(await exists(file)).toBe(false);
  });

  it("touches nothing when another instance holds the lock", async () => {
    await releaseStoreLock();
    await fs.mkdir(annotationsDir(), { recursive: true });
    await fs.writeFile(path.join(annotationsDir(), "store.lock"), String(process.pid));
    expect(await acquireStoreLock()).toBe("readonly");
    expect(isStoreLockHeld()).toBe(false);

    const protectedBytes = JSON.stringify({
      ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE]),
      annotations: [],
    });
    const randomBytes = JSON.stringify(envelopeWithTombstones(HASH_B, FILE_B, [RANDOM_STONE]));
    await writeStale(protectedBytes);
    await writeStale(randomBytes, `${HASH_B}.json`);

    expect(await cleanupOrphanedAnnotationFiles()).toEqual({
      cleaned: 0,
      trimmed: 0,
      kept: 0,
      raced: 0,
      failed: 0,
    });
    expect(await fs.readFile(target(), "utf-8")).toBe(protectedBytes);
    expect(await fs.readFile(target(`${HASH_B}.json`), "utf-8")).toBe(randomBytes);
  });

  it("keeps a protected envelope unrewritten with the store feature off", async () => {
    await releaseStoreLock();
    process.env.TANDEM_ANNOTATION_STORE = "off";
    const trimmable = JSON.stringify({
      ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE]),
      annotations: [],
      replies: [replyRecord()],
    });
    await writeStale(trimmable);

    const result = await cleanupOrphanedAnnotationFiles();
    expect(result.kept).toBe(1);
    expect(await fs.readFile(target(), "utf-8")).toBe(trimmable);
  });

  it("trims a stale envelope whose unreadable rows are replies, and parks no copy", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeStale(
      JSON.stringify({
        ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE]),
        annotations: [],
        replies: [replyRecord(), 42],
      }),
    );

    const result = await cleanupOrphanedAnnotationFiles();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    expect(result.trimmed).toBe(1);
    expect((await readEnvelope(HASH))?.tombstones).toEqual([TUTORIAL_STONE]);
    const names = await fs.readdir(annotationsDir());
    expect(names.filter((n) => n.includes(".partial."))).toEqual([]);
  });

  it("unlinks a stale envelope with an unreadable annotation row, which could be a replayed seed", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeStale(
      JSON.stringify({
        ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE]),
        meta: { filePath: FILE, lastUpdated: NOW, keyIdentity: KEY_IDENTITY_FORMAT },
        annotations: [{ ...annRecord({ id: "tutorial-comment-1", rev: 9 }), type: "suggestion" }],
      }),
    );

    const result = await cleanupOrphanedAnnotationFiles();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    expect(result.cleaned).toBe(1);
  });

  it("keeps the original and counts a failure when the rewrite cannot land", async () => {
    const bytes = JSON.stringify({
      ...envelopeWithTombstones(HASH, FILE, [TUTORIAL_STONE]),
      annotations: [],
      replies: [replyRecord()],
    });
    await writeStale(bytes);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rename = vi
      .spyOn(fs, "rename")
      .mockRejectedValue(Object.assign(new Error("i/o"), { code: "EIO" }));

    try {
      const result = await cleanupOrphanedAnnotationFiles();
      expect(result.failed).toBe(1);
      expect(result.trimmed).toBe(0);
    } finally {
      rename.mockRestore();
      errorSpy.mockRestore();
    }
    expect(await fs.readFile(target(), "utf-8")).toBe(bytes);
  });
});
