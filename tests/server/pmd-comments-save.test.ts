/**
 * Tandem's comments in a `.pmd` through the real open, answer and save.
 *
 * What must hold: nothing goes in before the user says so for that file, and
 * Claude's save never says it; a note, a private reply and what Solo mode holds
 * never go in; one resolved or removed comes out again; and the file read back
 * shows nobody their own comments as a stranger's.
 */
import type { Request, Response } from "express";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-pmd-out-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});

// The real watcher would leave fs handles open across the suite.
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
}));

import { docHash } from "../../src/server/annotations/doc-hash.js";
import { removeAnnotationRecord } from "../../src/server/annotations/lifecycle.js";
import { cleanupOrphanedAnnotationFiles } from "../../src/server/annotations/orphan-sweep.js";
import {
  type CommentChoice,
  commentChoice,
  kept,
  PMD_COMMENTS_FILE_NAME,
} from "../../src/server/annotations/pmd-comment-store.js";
import { getAnnotationsDir } from "../../src/server/annotations/store.js";
import { forgetTombstones, getTombstones } from "../../src/server/annotations/sync.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { fileCommentsSettled } from "../../src/server/documents/pmd-comments-in.js";
import { mayStillGo, ownCommentId } from "../../src/server/documents/pmd-comments-out.js";
import { commentsWritten } from "../../src/server/documents/pmd-save.js";
import { reloadFromDisk } from "../../src/server/documents/watcher.js";
import type { CommentsOut } from "../../src/server/file-io/pmd/comments-out.js";
import { docIdFromPath, extractText } from "../../src/server/mcp/document-model.js";
import {
  closeDocumentById,
  renameDocument,
  saveDocumentToDisk,
} from "../../src/server/mcp/document-service.js";
import { makePmdCommentsHandler } from "../../src/server/mcp/routes/pmd-comments.js";
import { createOwnWindowPolicy } from "../../src/server/models/own-window.js";
import { getBuffer, resetForTesting } from "../../src/server/notifications.js";
import { resolveAppDataDir, SESSION_DIR } from "../../src/server/platform.js";
import { anchoredRange } from "../../src/server/positions.js";
import { cleanupStaleTombstones } from "../../src/server/session/manager.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
  Y_MAP_DOCUMENT_META,
  Y_MAP_MODE,
  Y_MAP_PMD_COMMENTS,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import { toFlatOffset } from "../../src/shared/positions/types.js";
import type { Annotation, AnnotationReply } from "../../src/shared/types.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { clearOpenDocs } from "../helpers/doc-service.js";

const OWN = "http://127.0.0.1:3479";
const handler = makePmdCommentsHandler(
  createOwnWindowPolicy({ getBound: () => ({ address: "127.0.0.1", port: 3479 }), desktop: false }),
);

const SAM = "::: comment {#sam1 at=1 quote=plan by=Sam date=2026-12-01T09:00:00Z}\nWhy this?\n:::";
const pmd = (body: string, comments = "") =>
  `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n${comments && `%PMD:comments\n${comments}\n`}%PMD:end\n`;

const setMode = (mode: "solo" | "tandem" | undefined) => {
  const map = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_USER_AWARENESS);
  if (mode) map.set(Y_MAP_MODE, mode);
  else map.delete(Y_MAP_MODE);
};
const stateOf = (doc: Y.Doc) => doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_PMD_COMMENTS);
const annotations = (doc: Y.Doc) => doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
const replies = (doc: Y.Doc) => doc.getMap<AnnotationReply>(Y_MAP_ANNOTATION_REPLIES);

let n = 0;
/** A comment on `passage`, as the editor or a tool would leave it. */
function put(doc: Y.Doc, passage: string, over: Partial<Annotation> = {}): string {
  const id = `ann_${++n}`;
  const from = extractText(doc).indexOf(passage);
  const r = anchoredRange(doc, toFlatOffset(from), toFlatOffset(from + passage.length));
  if (!r.ok) throw new Error("no such passage");
  withBrowser(doc, () =>
    annotations(doc).set(id, {
      id,
      author: "user",
      type: "comment",
      audience: "outbound",
      status: "pending",
      content: `About ${passage}`,
      timestamp: Date.UTC(2026, 11, 24, 10, n),
      range: r.range,
      ...(r.fullyAnchored ? { relRange: r.relRange } : {}),
      ...over,
    } as Annotation),
  );
  return id;
}
function answer(doc: Y.Doc, annotationId: string, over: Partial<AnnotationReply> = {}): string {
  const id = `rep_${++n}`;
  withBrowser(doc, () =>
    replies(doc).set(id, {
      id,
      annotationId,
      author: "user",
      text: `Answer ${n}`,
      timestamp: Date.UTC(2026, 11, 24, 11, n),
      ...over,
    }),
  );
  return id;
}

let tmpDir: string;
async function open(body = "# The plan\n\nShip the first part, then the second.", comments = "") {
  const p = path.join(tmpDir, `f${++n}.pmd`);
  await fs.writeFile(p, pmd(body, comments), "utf-8");
  const { documentId: id } = await openFromDisk(p);
  await fileCommentsSettled(id);
  const doc = getOrCreateDocument(id);
  const read = () => fs.readFile(p, "utf-8");
  const save = async (source: "manual" | "mcp" = "manual") => {
    const r = await saveDocumentToDisk(id, source);
    await fileCommentsSettled(id);
    return r;
  };
  const say = async (body: Record<string, unknown>, origin: string | undefined = OWN) => {
    const res = { status: 200, body: undefined as unknown };
    await handler(
      {
        body: { documentId: id, ...body },
        headers: { origin },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as Request,
      {
        status(code: number) {
          res.status = code;
          return this;
        },
        json(b: unknown) {
          res.body = b;
        },
      } as unknown as Response,
    );
    await fileCommentsSettled(id);
    return res;
  };
  return { p, id, doc, read, save, say };
}

beforeEach(async () => {
  clearOpenDocs();
  resetForTesting();
  setMode("tandem");
  // A file that is gone hands its comments to the next one like it, as after a rename.
  await fs.rm(resolveAppDataDir(), { recursive: true, force: true });
  await fs.mkdir(SESSION_DIR, { recursive: true });
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-pmd-out-"));
});
afterEach(async () => {
  setMode(undefined);
  clearOpenDocs();
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});
afterAll(async () => {
  await teardownFileAppDataDir();
});

describe("asking", () => {
  it("writes nothing before the answer, asks after a save, and once is enough", async () => {
    const { doc, read, save, say, p } = await open();
    const before = await read();
    expect(stateOf(doc)).toEqual({ answer: null, waiting: 0 });
    put(doc, "first part");
    expect((await save()).status).toBe("saved");
    expect(await read()).toBe(before);
    expect(stateOf(doc)).toEqual({ answer: null, waiting: 1 });

    const said = await say({ answer: "in", name: "Bryan" });
    expect(said).toMatchObject({ status: 200, body: { data: { save: { status: "saved" } } } });
    expect(await read()).toContain('quote="first part" by=Bryan date=2026-12-24T10:');
    expect(await read()).toContain("\nAbout first part\n:::\n%PMD:end");
    expect(stateOf(doc)).toEqual({ answer: "in", waiting: 0, name: "Bryan" });

    // The next one goes in with no question, and the answer outlives the tab.
    put(doc, "second");
    await save();
    expect(await read()).toContain("About second");
    clearOpenDocs();
    const { documentId } = await openFromDisk(p);
    await fileCommentsSettled(documentId);
    expect(stateOf(getOrCreateDocument(documentId))).toEqual({
      answer: "in",
      waiting: 0,
      name: "Bryan",
    });
  });

  it("a no is kept too, and after a yes it takes them out again", async () => {
    const { doc, read, save, say } = await open(undefined, SAM);
    const before = await read();
    put(doc, "first part");
    await say({ answer: "out", name: "" });
    await save();
    expect(await read()).toBe(before);
    expect(stateOf(doc)).toEqual({ answer: "out", waiting: 0, name: "Reviewer" });
    await say({ answer: "in", name: "" });
    expect(await read()).toContain("by=Reviewer");
    await say({ answer: "out", name: "" });
    expect(await read()).toBe(before);
  });

  it("Claude's save neither asks nor touches them", async () => {
    const { doc, read, save, say } = await open();
    const before = await read();
    put(doc, "first part");
    await save("mcp");
    expect(await read()).toBe(before);
    expect(stateOf(doc)).toEqual({ answer: null, waiting: 0 });
    await say({ answer: "in", name: "Bryan" });
    const one = await read();
    put(doc, "second");
    await save("mcp");
    expect(await read()).toBe(one);
  });

  it("asks nothing when only notes were made", async () => {
    const { doc, save } = await open();
    put(doc, "first part", { type: "note", audience: "private" });
    await save();
    expect(stateOf(doc)).toEqual({ answer: null, waiting: 0 });
  });

  it("takes an answer from Tandem's own window only", async () => {
    const { p, doc, say } = await open();
    put(doc, "first part");
    for (const origin of [undefined, "http://127.0.0.1:5000", "https://evil.example"]) {
      // `undefined` would take the default, so it goes in as an empty header.
      expect((await say({ answer: "in", name: "B" }, origin ?? "")).status).toBe(403);
    }
    expect((await say({ answer: "maybe", name: "B" })).status).toBe(400);
    expect((await say({ answer: "in" })).status).toBe(400);
    expect((await say({ answer: "in", name: "x".repeat(129) })).status).toBe(400);
    expect((await say({ documentId: "nope", answer: "in", name: "B" })).status).toBe(400);
    expect(commentChoice(p)).toBeUndefined();
  });

  it("a store it can't read is no answer", async () => {
    const { p, doc, save, say, read } = await open();
    put(doc, "first part");
    await say({ answer: "in", name: "Bryan" });
    const file = path.join(resolveAppDataDir(), PMD_COMMENTS_FILE_NAME);
    expect(await fs.readFile(file, "utf-8")).not.toContain(path.basename(p));
    const one = await read();
    await fs.writeFile(file, '{"version":2,"files":[]}');
    put(doc, "second");
    await save();
    expect(await read()).toBe(one);
    expect(stateOf(doc)).toEqual({ answer: null, waiting: 2 });
  });
});

describe("while the saved comments can't be read", () => {
  it("the file's own are left as they are, and so is the margin", async () => {
    // The store makes its folder once a run, and `beforeEach` took it away.
    await fs.mkdir(getAnnotationsDir(), { recursive: true });
    const { p, doc, read, save, say } = await open(undefined, SAM);
    put(doc, "first part");
    await say({ answer: "in", name: "Bryan" });
    const both = await read();
    expect(both).toContain("About first part");
    await closeDocumentById(docIdFromPath(p));
    removeDocument(docIdFromPath(p));

    const target = path.join(getAnnotationsDir(), `${docHash(p)}.json`);
    const kept = await fs.readFile(target, "utf-8");
    const real = fs.readFile as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
      if (args[0] === target) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return real(...args);
    }) as never);
    try {
      const { documentId } = await openFromDisk(p);
      await fileCommentsSettled(documentId);
      const again = getOrCreateDocument(documentId);
      expect(annotations(again).size).toBe(0);
      put(again, "second");
      expect((await save()).pmdNotices).toEqual([
        "The comments in the file were left as they are.",
      ]);
      expect(await read()).toBe(both);
      // Nor is the user asked about them.
      expect(stateOf(again)).toBeUndefined();
      await closeDocumentById(documentId);
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(target, "utf-8")).toBe(kept);
    removeDocument(docIdFromPath(p));
    const { documentId } = await openFromDisk(p);
    await fileCommentsSettled(documentId);
    expect(annotations(getOrCreateDocument(documentId)).size).toBe(2);
  });
});

describe("what goes in", () => {
  it("yours and Claude's, with answers and suggestions, and none of what is private", async () => {
    const { doc, read, say } = await open(undefined, SAM);
    const mine = put(doc, "first part");
    answer(doc, mine, { author: "claude", text: "Because of the date." });
    answer(doc, mine, { author: "claude", text: "On it", inProgress: true });
    answer(doc, mine, { text: "SECRET reply", private: true });
    put(doc, "second", { author: "claude", content: "Shorter", suggestedText: "next" });
    put(doc, "Ship", { type: "note", audience: "private", content: "SECRET note" });
    put(doc, "Ship", { audience: "private", content: "SECRET comment" });
    put(doc, "Ship", { type: "highlight", audience: "private", content: "SECRET mark" });
    put(doc, "Ship", { status: "dismissed", content: "SECRET closed" });
    const note = [...annotations(doc).values()].find((a) => a.author === "import")!;
    // Answering a colleague is private from Claude here, and goes in the file.
    answer(doc, note.id, { text: "To save time.", private: true });
    await say({ answer: "in", name: "Bryan" });

    const file = await read();
    expect(file).not.toMatch(/SECRET|On it/);
    expect(file).toContain(SAM);
    expect(file).toMatch(/\{#tandem-\w+ re=tandem-\w+ by=Claude [^}]+\}\nBecause of the date\./);
    expect(file).toMatch(/quote=second by=Claude [^}]+\}\nShorter\n\nSuggested change: next\n/);
    expect(file).toMatch(/re=sam1 by=Bryan [^}]+\}\nTo save time\./);
    expect(file.match(/^::: comment/gm)).toHaveLength(5);
  });

  it("what Solo holds stays out until it is released, and out of a notice's reach", async () => {
    const { doc, read, save, say } = await open();
    await say({ answer: "in", name: "Bryan" });
    setMode("solo");
    const held = put(doc, "first part", { heldInSolo: true });
    answer(doc, held, { heldInSolo: true });
    const r = await save();
    expect(await read()).not.toContain("%PMD:comments");
    expect(r.pmdNotices).toEqual([expect.stringContaining("2 comments aren't in the file")]);
    // The mode was lost in a restart: the marks still hold them.
    setMode(undefined);
    await save();
    expect(await read()).not.toContain("%PMD:comments");
    setMode("tandem");
    await save();
    expect(await read()).toContain("About first part");
    // Held again, one that is in the file already is left as it is.
    setMode("solo");
    await save();
    expect(await read()).toContain("About first part");
  });

  it("one resolved or removed comes out, but not from under a colleague's answer", async () => {
    const { p, id, doc, read, save, say } = await open();
    const [a, b, c] = ["Ship", "first part", "second"].map((t) => put(doc, t));
    await say({ answer: "in", name: "Bryan" });
    const theirs = (await read()).replace(
      "\n%PMD:end",
      `\n\n::: comment {#x9 re=${ownCommentId(c)} by=Sam}\nAgreed.\n:::\n%PMD:end`,
    );
    await fs.writeFile(p, theirs, "utf-8");
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    const now = getOrCreateDocument(id);
    withBrowser(now, () =>
      annotations(now).set(a, { ...annotations(now).get(a)!, status: "accepted" }),
    );
    removeAnnotationRecord(now, b);
    removeAnnotationRecord(now, c);
    await save();
    const file = await read();
    expect(file).not.toMatch(/About Ship|About first part/);
    expect(file).toContain("About second");
    expect(file).toContain("Agreed.");
    // None of them comes back as someone else's.
    expect([...annotations(now).keys()]).toEqual([a]);
  });

  it("asked again right before the write, one that may no longer go stops the save", async () => {
    const { doc } = await open();
    const a = put(doc, "first part");
    const out = [{ id: ownCommentId(a) }] as unknown as Parameters<typeof mayStillGo>[1];
    expect(mayStillGo(doc, out)).toBe(true);
    setMode("solo");
    expect(mayStillGo(doc, out)).toBe(false);
    setMode("tandem");
    removeAnnotationRecord(doc, a);
    expect(mayStillGo(doc, out)).toBe(false);
  });

  it("that check gets the comments the merged text holds, which the worker's count does not tell", () => {
    const put = [{ id: "tandem-1" }] as unknown as CommentsOut["put"];
    const input = { comments: { put, remove: [] } } as unknown as Parameters<
      typeof commentsWritten
    >[0];
    // The worker sets `commentsLeft` on every reply, 0 when all were written.
    const answers = { removed: [], restored: [] };
    const merged = {
      text: "",
      changed: true,
      hidden: false,
      notices: [],
      answers,
      commentsLeft: 0,
    };
    expect(commentsWritten(input, merged)).toBe(put);
    expect(commentsWritten(input, { ...merged, commentsLeft: 1, textOnly: true })).toEqual([]);
  });
});

describe("whose a comment in the file is", () => {
  const THREAD = /About first part|Answer/;
  const reopen = async (id: string, p: string) => {
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    return getOrCreateDocument(id);
  };

  it("one deleted here with its answers leaves the file, answers and all", async () => {
    const { doc, read, save, say } = await open();
    const before = await read();
    const a = put(doc, "first part");
    answer(doc, a);
    await say({ answer: "in", name: "Bryan" });
    expect(await read()).toMatch(THREAD);
    removeAnnotationRecord(doc, a);
    await save();
    expect(await read()).toBe(before);
  });

  it("an answer under a file's comment leaves with the note the user removed", async () => {
    const { doc, read, save, say } = await open(undefined, SAM);
    const before = await read();
    const [note] = [...annotations(doc).keys()];
    answer(doc, note, { private: true });
    await say({ answer: "in", name: "Bryan" });
    expect(await read()).toContain("Answer");
    removeAnnotationRecord(doc, note);
    await save();
    expect(await read()).toBe(before);
  });

  it("one deleted here is never a stranger's, however long ago its deletion was", async () => {
    const { p, id, doc, read, say } = await open();
    const [a] = [put(doc, "first part"), put(doc, "second")];
    await say({ answer: "in", name: "Bryan" });
    removeAnnotationRecord(doc, a);
    forgetTombstones(docHash(p), [a]);
    const now = await reopen(id, p);
    expect(await read()).toContain("About first part");
    expect([...annotations(now).values()].map((x) => x.author)).toEqual(["user"]);
  });

  it("the records of a file with comments in it don't age out at startup", async () => {
    const { p, doc, say } = await open();
    const a = put(doc, "first part");
    await say({ answer: "in", name: "Bryan" });
    removeAnnotationRecord(doc, a);
    clearOpenDocs();
    const dir = path.join(resolveAppDataDir(), "annotations");
    const file = path.join(dir, `${docHash(p)}.json`);
    const long = Date.now() - 400 * 24 * 60 * 60 * 1000;
    const env = {
      schemaVersion: 1,
      docHash: docHash(p),
      meta: { filePath: p, lastUpdated: long },
      annotations: [],
      tombstones: [{ id: a, rev: 1, deletedAt: long }],
      replies: [],
    };
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, JSON.stringify(env));
    await fs.utimes(file, long / 1000, long / 1000);
    const bytes = await fs.readFile(file, "utf-8");
    await cleanupOrphanedAnnotationFiles();
    await cleanupStaleTombstones();
    expect(await fs.readFile(file, "utf-8")).toBe(bytes);
  });

  it("with every record lost, the file keeps them and shows them as notes", async () => {
    const { p, id, doc, read, save, say } = await open();
    put(doc, "first part");
    await say({ answer: "in", name: "Bryan" });
    clearOpenDocs();
    const store = path.join(resolveAppDataDir(), PMD_COMMENTS_FILE_NAME);
    const answers = await fs.readFile(store);
    await fs.rm(resolveAppDataDir(), { recursive: true, force: true });
    await fs.mkdir(SESSION_DIR, { recursive: true });
    await fs.writeFile(store, answers);
    withInternal(doc, () => annotations(doc).clear());
    forgetTombstones(
      docHash(p),
      getTombstones(docHash(p)).map((t) => t.id),
    );
    // A new document, as after a restart.
    removeDocument(id);
    await openFromDisk(p);
    await fileCommentsSettled(id);
    const now = getOrCreateDocument(id);
    expect([...annotations(now).values()].map((x) => x.type)).toEqual(["note"]);
    expect(commentChoice(p)?.ids).toEqual([]);
    await save();
    expect(await read()).toContain("About first part");
  });

  it("the answer and the ids go with a rename, and the old path keeps none", async () => {
    const { p, id, doc, say } = await open();
    const a = put(doc, "first part");
    await say({ answer: "in", name: "Bryan" });
    const r = await renameDocument(id, "moved.pmd");
    expect(r).toMatchObject({ status: "renamed" });
    expect(commentChoice(p)).toBeUndefined();
    expect(commentChoice(path.join(tmpDir, "moved.pmd"))).toEqual({
      answer: "in",
      name: "Bryan",
      ids: [ownCommentId(a)],
    });
  });

  it("a damaged record costs neither the save nor the other comments", async () => {
    const { doc, read, save, say } = await open();
    put(doc, "first part");
    await say({ answer: "in", name: "Bryan" });
    withInternal(doc, () => {
      annotations(doc).set("bad1", { id: "bad1" } as Annotation);
      annotations(doc).set("bad2", {
        id: "bad2",
        type: "comment",
        author: "user",
        audience: "outbound",
        status: "pending",
        content: "No place",
      } as unknown as Annotation);
      ((doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(
        0,
        "Now ",
      );
    });
    expect((await save()).status).toBe("saved");
    expect(await read()).toContain("# Now The plan");
    expect(await read()).toContain("About first part");
  });

  it("never overwrites the answers a newer Tandem stored", async () => {
    const { p, say } = await open();
    const file = path.join(resolveAppDataDir(), PMD_COMMENTS_FILE_NAME);
    const newer = JSON.stringify({ version: 2, files: [] });
    await fs.writeFile(file, newer);
    expect((await say({ answer: "in", name: "Bryan" })).status).toBe(500);
    expect(await fs.readFile(file, "utf-8")).toBe(newer);
    expect(commentChoice(p)).toBeUndefined();
  });
});

describe("the store of answers and ids", () => {
  it("past its cap drops answers alone before an entry whose ids keep a file's records", () => {
    const entry = (n: number, ids: string[]): [string, CommentChoice] => [
      `f${n}`,
      { answer: "in", name: "Bryan", ids },
    ];
    const entries = [
      entry(0, ["tandem-1"]),
      ...Array.from({ length: 2_000 }, (_, i) => entry(i + 1, [])),
    ];
    const out = kept(entries);
    expect(out).toHaveLength(2_000);
    expect(out[0][0]).toBe("f0");
    expect(out.some(([k]) => k === "f1")).toBe(false);
  });
});

describe("reading the file back", () => {
  it("shows a colleague's answer in the thread it is in, privately, and says nothing", async () => {
    const { p, id, doc, read, save, say } = await open();
    const mine = put(doc, "first part");
    const own = answer(doc, mine);
    await say({ answer: "in", name: "Bryan" });
    await fs.writeFile(
      p,
      (await read()).replace(
        "\n%PMD:end",
        `\n\n::: comment {#x1 re=${ownCommentId(own)} by=Sam}\nAgreed.\n:::\n\n::: comment {#tandem-000000000000 by=Bryan}\nNot mine\n:::\n%PMD:end`,
      ),
    );
    resetForTesting();
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    const now = getOrCreateDocument(id);
    const got = [...replies(now).values()].filter((r) => r.author === "import");
    expect(got).toEqual([
      expect.objectContaining({
        annotationId: mine,
        text: "Agreed.",
        importAuthor: "Sam",
        private: true,
      }),
    ]);
    // One that only looks like ours is a stranger's note.
    const notes = [...annotations(now).values()].filter((a) => a.id !== mine);
    expect(notes).toEqual([
      expect.objectContaining({ author: "import", type: "note", audience: "private" }),
    ]);
    expect(JSON.stringify(getBuffer())).not.toMatch(/Agreed|Sam|Not mine/);

    // Saved again with nothing new, the file stays as it is; without his answer, that goes.
    const theirs = await read();
    await save();
    expect(await read()).toBe(theirs);
    await fs.writeFile(p, theirs.replace(/::: comment \{#x1[^]*?\n:::\n\n/, ""));
    await reloadFromDisk(id, p, "pmd");
    await fileCommentsSettled(id);
    expect([...replies(getOrCreateDocument(id)).values()].map((r) => r.author)).toEqual(["user"]);
  });

  it("text and comments go in together, and a changed comment is written over the old one", async () => {
    const { doc, read, save, say } = await open();
    const a = put(doc, "second");
    await say({ answer: "in", name: "Bryan" });
    const heading = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    withBrowser(doc, () => {
      (heading.get(0) as Y.XmlText).insert(0, "All of ");
      annotations(doc).set(a, { ...annotations(doc).get(a)!, content: "Reworded" });
    });
    expect((await save()).status).toBe("saved");
    const file = await read();
    expect(file).toContain("# All of The plan");
    expect(file).toContain("quote=second");
    expect(file).toContain("\nReworded\n");
    expect(file.match(/^::: comment/gm)).toHaveLength(1);
  });
});
