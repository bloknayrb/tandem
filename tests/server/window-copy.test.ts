/**
 * #2837: what a window still held when the server restarted is kept, never
 * merged. `keepWindowText` puts text the live document does not have into a
 * backup or a scratchpad; `addMissingComments` writes the user's own comments
 * again. Both read the window's Y.Doc as evidence only.
 */
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/server/platform"), async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/server/platform")>();
  const osMod = await import("os");
  const pathMod = await import("path");
  const cryptoMod = await import("crypto");
  const appDataDir = pathMod.join(osMod.tmpdir(), `tandem-test-wcopy-${cryptoMod.randomUUID()}`);
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
  return { ...original, SESSION_DIR: pathMod.join(appDataDir, "sessions") };
});
vi.mock(import("../../src/server/file-watcher"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/file-watcher")>()),
  watchFile: vi.fn(),
  suppressNextChange: vi.fn(),
  recordSelfWrite: vi.fn(),
}));

import type { Request, Response } from "express";
import { recordTombstone } from "../../src/server/annotations/sync.js";
import { openFromDisk } from "../../src/server/documents/open.js";
import { getActiveDocId } from "../../src/server/documents/registry.js";
import { removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { addMissingComments, keepWindowText } from "../../src/server/documents/window-copy.js";
import { getFileSyncContext } from "../../src/server/events/file-sync-registry.js";
import {
  docBackupSnapshotPath,
  docBackupsRoot,
  listDocBackups,
} from "../../src/server/file-io/doc-backup.js";
import { getAdapter } from "../../src/server/file-io/index.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { handleWindowCopy } from "../../src/server/mcp/routes/window-copy.js";
import { resolveAppDataDir } from "../../src/server/platform.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  TAURI_HOSTNAME,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
} from "../../src/shared/constants.js";
import { withBrowser, withMcp } from "../../src/shared/origins.js";
import type { Annotation } from "../../src/shared/types.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";
import { setCtrlMode } from "../helpers/ctrl-mode.js";

const COPY_ID = "11111111-2222-4333-8444-555555555555";
let tmpDir: string;
/**
 * Removed only when the whole file is done. Several tests open the same words,
 * and a file that is gone looks renamed to the next one with those words: rename
 * recovery then hands it the first test's stored comments, if they were written
 * by then.
 */
const tmpDirs: string[] = [];

beforeEach(async () => {
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  setActiveDocId(null);
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-wcopy-"));
  tmpDirs.push(tmpDir);
  await fs.rm(docBackupsRoot(resolveAppDataDir()), { recursive: true, force: true });
  setCtrlMode("tandem");
});
afterAll(async () => {
  for (const dir of tmpDirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  await teardownFileAppDataDir();
});

async function open(name: string, body: string) {
  const filePath = path.join(tmpDir, name);
  await fs.writeFile(filePath, body);
  const { documentId } = await openFromDisk(filePath);
  return { filePath, id: documentId, live: getOrCreateDocument(documentId) };
}

/** A window's Y.Doc: everything `live` has now, and a life of its own after. */
function windowOf(live: Y.Doc): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
  return doc;
}

/** A Y.Doc with the same words and no shared history, as after a fresh parse. */
async function parsed(text: string, format = "md"): Promise<Y.Doc> {
  const doc = new Y.Doc();
  const adapter = getAdapter(format);
  const prepared = await adapter.parse(text);
  withMcp(doc, () => adapter.apply(doc, prepared));
  return doc;
}

/** Type at the end of block `index`, as the editor would. */
function typeIn(doc: Y.Doc, index: number, text: string): void {
  const block = doc.getXmlFragment("default").get(index) as Y.XmlElement;
  const node = block.get(0) as Y.XmlText;
  withBrowser(doc, () => node.insert(node.length, text));
}

function comment(doc: Y.Doc, id: string, covered: string, over: Partial<Annotation> = {}): void {
  const from = extractText(doc).indexOf(covered);
  const ann = {
    id,
    author: "user",
    type: "comment",
    status: "pending",
    content: `about ${covered}`,
    range: { from, to: from + covered.length },
    textSnapshot: covered,
    timestamp: Date.now(),
    rev: 1,
    ...over,
  };
  withBrowser(doc, () => doc.getMap(Y_MAP_ANNOTATIONS).set(id, ann));
}

const stored = (doc: Y.Doc, id: string) =>
  doc.getMap(Y_MAP_ANNOTATIONS).get(id) as Annotation | undefined;

async function backups(filePath: string): Promise<string[]> {
  const listed = await listDocBackups(filePath, resolveAppDataDir());
  return Promise.all(
    listed.map((b) =>
      fs.readFile(docBackupSnapshotPath(filePath, resolveAppDataDir(), b.name)!, "utf-8"),
    ),
  );
}

describe("keepWindowText", () => {
  it("keeps text the live document does not have, and leaves that document alone", async () => {
    const { filePath, id, live } = await open("a.md", "one\n\ntwo\n");
    const copy = windowOf(live);
    typeIn(copy, 1, " typed while down");

    const outcome = await keepWindowText(id, copy, COPY_ID);

    expect(outcome.kind).toBe("backup");
    expect(await backups(filePath)).toEqual([expect.stringContaining("two typed while down")]);
    expect(extractText(live)).not.toContain("typed while down");
  });

  it("keeps nothing when the document already reads the same", async () => {
    const { filePath, id } = await open("same.md", "one\n\ntwo\n");
    expect(await keepWindowText(id, await parsed("one\n\ntwo\n"), COPY_ID)).toEqual({
      kind: "nothing-lost",
    });
    expect(await backups(filePath)).toEqual([]);
  });

  it("does not call a blank paragraph the file cannot hold a loss", async () => {
    const { filePath, id, live } = await open("blank.md", "one\n\ntwo\n");
    const copy = windowOf(live);
    withBrowser(copy, () =>
      copy.getXmlFragment("default").insert(2, [new Y.XmlElement("paragraph")]),
    );
    expect(await keepWindowText(id, copy, COPY_ID)).toEqual({ kind: "nothing-lost" });
    expect(await backups(filePath)).toEqual([]);
  });

  it("uses a scratchpad when no backup can be written, once, without switching to it", async () => {
    const { id, live } = await open("full.md", "one\n");
    const copy = windowOf(live);
    typeIn(copy, 0, " precious");
    await fs.mkdir(resolveAppDataDir(), { recursive: true });
    await fs.writeFile(docBackupsRoot(resolveAppDataDir()), "not a directory");
    const before = getOpenDocs().size;

    const first = await keepWindowText(id, copy, COPY_ID);
    const again = await keepWindowText(id, copy, COPY_ID);

    expect(first.kind).toBe("scratchpad");
    expect(again).toEqual(first);
    expect(getOpenDocs().size).toBe(before + 1);
    expect(getActiveDocId()).toBe(id);
    const scratchpad = first.kind === "scratchpad" ? first.documentId : "";
    expect(extractText(getOrCreateDocument(scratchpad))).toContain("one precious");
  });

  it("keeps nothing of an unchanged document in a format Tandem does not save", async () => {
    const { id } = await open("w.md", "one\n\ntwo\n");
    getOpenDocs().get(id)!.format = "html";
    const before = getOpenDocs().size;
    const same = await keepWindowText(id, await parsed("one\n\ntwo\n"), COPY_ID);
    expect(same).toEqual({ kind: "nothing-lost" });
    expect(getOpenDocs().size).toBe(before);
    const changed = await keepWindowText(id, await parsed("one\n\ntwo more\n"), COPY_ID);
    expect(changed.kind).toBe("scratchpad");
  });

  it("uses a scratchpad when the document is no longer open", async () => {
    const outcome = await keepWindowText("gone-000", await parsed("orphan text\n"), COPY_ID);
    expect(outcome.kind).toBe("scratchpad");
  });
});

describe("addMissingComments", () => {
  it("adds a comment that never arrived, anchored in the live document", async () => {
    const { id, live } = await open("c.md", "one\n\ntwo\n");
    const copy = windowOf(live);
    comment(copy, "ann_new", "two");
    // Text the live document has gained since moves it along.
    typeIn(live, 0, " and more");

    expect(addMissingComments(id, copy)).toEqual({ added: 1, unplaced: 0, lost: 0 });

    const ann = stored(live, "ann_new")!;
    expect(extractText(live).slice(ann.range.from, ann.range.to)).toBe("two");
    expect(ann.relRange).toBeDefined();
    expect(ann.heldInSolo).toBeUndefined();
  });

  it("keeps a comment whose text is gone, and counts it as without a place", async () => {
    const { id, live } = await open("d.md", "one\n\ntwo\n");
    const copy = windowOf(live);
    typeIn(copy, 1, " typed");
    comment(copy, "ann_typed", " typed");
    expect(addMissingComments(id, copy)).toEqual({ added: 1, unplaced: 1, lost: 0 });
    expect(stored(live, "ann_typed")).toMatchObject({ textSnapshot: " typed" });
  });

  it("never brings back one that was deleted, or writes over one that exists", async () => {
    const { id, live } = await open("e.md", "one\n\ntwo\n");
    comment(live, "ann_live", "one", { content: "the server's" });
    const copy = windowOf(live);
    comment(copy, "ann_live", "one", { content: "the window's" });
    comment(copy, "ann_deleted", "two");
    recordTombstone(getFileSyncContext(id)!.docHash, "ann_deleted", 1);

    expect(addMissingComments(id, copy)?.added).toBe(0);

    expect(stored(live, "ann_live")?.content).toBe("the server's");
    expect(stored(live, "ann_deleted")).toBeUndefined();
  });

  it("carries only the user's own pending records, and no replies", async () => {
    const { id, live } = await open("f.md", "one\n\ntwo\n");
    const copy = windowOf(live);
    comment(copy, "ann_claude", "one", { author: "claude" });
    comment(copy, "ann_done", "one", { status: "dismissed" });
    comment(copy, "bad id!", "one");
    comment(copy, "ann_note", "two", { type: "note", audience: "private" });
    withBrowser(copy, () =>
      copy.getMap(Y_MAP_ANNOTATION_REPLIES).set("rep_1", {
        id: "rep_1",
        annotationId: "ann_note",
        author: "user",
        text: "hello",
        timestamp: 1,
        answers: "forged",
      }),
    );

    expect(addMissingComments(id, copy)?.added).toBe(1);

    expect([...live.getMap(Y_MAP_ANNOTATIONS).keys()]).toEqual(["ann_note"]);
    expect(stored(live, "ann_note")).toMatchObject({ type: "note", audience: "private" });
    expect(live.getMap(Y_MAP_ANNOTATION_REPLIES).size).toBe(0);
  });

  it("adds none to a document whose deletions are not recorded, and says how many", async () => {
    const outcome = await keepWindowText("gone-001", await parsed("pad\n"), COPY_ID);
    const id = outcome.kind === "scratchpad" ? outcome.documentId : "";
    const copy = windowOf(getOrCreateDocument(id));
    comment(copy, "ann_pad", "pad");
    expect(addMissingComments(id, copy)).toEqual({ added: 0, unplaced: 0, lost: 1 });
  });
});

describe("POST /api/document/window-copy", () => {
  async function post(
    query: Record<string, string>,
    body: unknown,
    over: { origin?: string; remoteAddress?: string } = {},
  ) {
    const answer = { status: 200, body: undefined as unknown };
    const res = {
      status(code: number) {
        answer.status = code;
        return res;
      },
      json(value: unknown) {
        answer.body = value;
      },
    } as unknown as Response;
    const req = {
      query: { copyId: COPY_ID, part: "text", mode: "tandem", ...query },
      body,
      headers: { origin: over.origin ?? `http://${TAURI_HOSTNAME}` },
      socket: { remoteAddress: over.remoteAddress ?? "127.0.0.1" },
    } as unknown as Request;
    await handleWindowCopy(req, res);
    return answer;
  }
  const state = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc));

  it("keeps the text, and adds the comments", async () => {
    const { id, live } = await open("r.md", "one\n\ntwo\n");
    const copy = windowOf(live);
    typeIn(copy, 0, " typed");
    comment(copy, "ann_r", "two");
    // Text does not wait for the mode; only a comment can be announced.
    expect(await post({ documentId: id, part: "text", mode: "solo" }, state(copy))).toEqual({
      status: 200,
      body: { kind: "backup", backupName: expect.any(String) },
    });
    expect(await post({ documentId: id, part: "comments" }, state(copy))).toEqual({
      status: 200,
      body: { added: 1, unplaced: 0, lost: 0 },
    });
  });

  it("refuses another origin, another computer, the control room and a malformed request", async () => {
    const { id, live } = await open("g.md", "one\n");
    const bytes = state(live);
    expect((await post({ documentId: id }, bytes, { origin: "https://evil.test" })).status).toBe(
      403,
    );
    expect((await post({ documentId: id }, bytes, { remoteAddress: "10.0.0.9" })).status).toBe(403);
    expect((await post({ documentId: CTRL_ROOM }, bytes)).status).toBe(400);
    expect((await post({ documentId: "../x" }, bytes)).status).toBe(400);
    expect((await post({ documentId: id, copyId: "x" }, bytes)).status).toBe(400);
    expect((await post({ documentId: id, part: "x" }, bytes)).status).toBe(400);
    expect((await post({ documentId: id }, undefined)).status).toBe(400);
    expect((await post({ documentId: id }, Buffer.from("not a state"))).status).toBe(400);
  });

  it("waits for the window's mode before adding a comment", async () => {
    const { id, live } = await open("m.md", "one\n");
    const copy = windowOf(live);
    comment(copy, "ann_solo", "one");
    for (const room of ["tandem", null] as const) {
      setCtrlMode(room);
      const res = await post({ documentId: id, part: "comments", mode: "solo" }, state(copy));
      expect(res.status).toBe(409);
      expect(stored(live, "ann_solo")).toBeUndefined();
    }
    setCtrlMode("solo");
    const res = await post({ documentId: id, part: "comments", mode: "solo" }, state(copy));
    expect(res.status).toBe(200);
    expect(stored(live, "ann_solo")).toBeDefined();
  });

  it("gives the same answer again when the window missed the first one", async () => {
    const { id, live } = await open("again.md", "one\n");
    const copy = windowOf(live);
    comment(copy, "ann_again", "one");
    const query = { documentId: id, part: "comments" };
    const first = await post(query, state(copy));
    expect(first.body).toEqual({ added: 1, unplaced: 0, lost: 0 });
    expect(await post(query, state(copy))).toEqual(first);
    expect(live.getMap(Y_MAP_ANNOTATIONS).size).toBe(1);
  });

  it("refuses comments for a document that has closed, so the window reports them", async () => {
    const copy = await parsed("one\n");
    comment(copy, "ann_closed", "one");
    const res = await post({ documentId: "gone-002", part: "comments" }, state(copy));
    expect(res.status).toBe(404);
  });

  it("reads one copy at a time", async () => {
    const { id, live } = await open("busy.md", "one\n");
    const copy = windowOf(live);
    typeIn(copy, 0, " x");
    const first = post({ documentId: id }, state(copy));
    expect((await post({ documentId: id }, state(copy))).status).toBe(503);
    expect((await first).status).toBe(200);
  });
});
