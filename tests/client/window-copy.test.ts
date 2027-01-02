/**
 * #2837: the window's side of a server restart. Its old Y.Docs are kept in
 * memory, compared with what came back, and sent only when something is
 * missing. The server's side is `tests/server/window-copy.test.ts`.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { areCopiesPending } from "../../src/client/hooks/unsent-changes.svelte.js";
import {
  createWindowCopies,
  resendLostChat,
  type WindowCopies,
  type WindowCopyReport,
} from "../../src/client/hooks/window-copy.js";
import { reportWindowCopy } from "../../src/client/hooks/window-copy-notice.js";
import {
  Y_MAP_ANNOTATIONS,
  Y_MAP_AWARENESS,
  Y_MAP_CHAT,
  Y_MAP_CHAT_DOCUMENT_NAMES,
  Y_MAP_DIRTY,
  Y_MAP_DOCUMENT_META,
  Y_MAP_OPEN_DOCUMENTS,
} from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import type { ChatMessage } from "../../src/shared/types.js";

function docOf(text: string): Y.Doc {
  const doc = new Y.Doc();
  withInternal(doc, () => {
    const block = new Y.XmlElement("paragraph");
    block.insert(0, [new Y.XmlText(text)]);
    doc.getXmlFragment("default").insert(0, [block]);
  });
  return doc;
}
function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}
const type = (doc: Y.Doc, text: string) =>
  withBrowser(doc, () => {
    const block = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    (block.get(0) as Y.XmlText).insert(0, text);
  });
const comment = (doc: Y.Doc, id: string, over = {}) =>
  withBrowser(doc, () =>
    doc
      .getMap(Y_MAP_ANNOTATIONS)
      .set(id, { id, author: "user", status: "pending", type: "comment", ...over }),
  );

class FakeProvider {
  synced = false;
  private readonly fns: Array<[string, (e: never) => void]> = [];
  on(event: string, fn: (e: never) => void) {
    this.fns.push([event, fn]);
  }
  emit(event: "unsyncedChanges" | "synced" | "status", payload: unknown) {
    for (const [name, fn] of this.fns) if (name === event) fn(payload as never);
  }
  unsynced(number: number) {
    this.emit("unsyncedChanges", { number });
  }
}

/** A control room that has just synced, listing `openIds`. */
function control(copies: WindowCopies, openIds: string[], ydoc = new Y.Doc()) {
  const provider = new FakeProvider();
  withInternal(ydoc, () =>
    ydoc.getMap(Y_MAP_DOCUMENT_META).set(
      Y_MAP_OPEN_DOCUMENTS,
      openIds.map((id) => ({ id })),
    ),
  );
  copies.trackControl(ydoc, provider);
  const sync = () => provider.emit("synced", { state: true });
  return { ydoc, provider, sync };
}

/** A document's new provider, in sync with what the server has. */
function synced(copies: WindowCopies, id: string, ydoc: Y.Doc) {
  const provider = new FakeProvider();
  copies.track({ id, filePath: `/x/${id}.md` }, ydoc, provider);
  provider.emit("synced", { state: true });
}

const reports: WindowCopyReport[] = [];
let answers: Array<{ status: number; body?: unknown } | "unreachable">;
let sent: URLSearchParams[];
let installId: string | null;
/** Which report throws, counted from 1. */
let throwOnReport: number;

beforeEach(() => {
  throwOnReport = 0;
  reports.length = 0;
  answers = [];
  sent = [];
  installId = "install-a";
});

function make() {
  return createWindowCopies({
    getInstallId: () => installId,
    getMode: () => "tandem",
    report: (r) => {
      if (reports.push(r) === throwOnReport) throw new Error("report failed");
    },
    sleep: async () => {},
    fetch: (async (url: string, init: RequestInit) => {
      // Without a limit, one request that never ends holds up every later copy.
      expect(init.signal).toBeInstanceOf(AbortSignal);
      sent.push(new URL(url).searchParams);
      const next = answers.shift() ?? { status: 200, body: {} };
      if (next === "unreachable") throw new TypeError("fetch failed");
      return { ok: next.status === 200, status: next.status, json: async () => next.body };
    }) as unknown as typeof fetch,
  });
}

/** One document the window was editing: its Y.Doc and what the server still has. */
function setup(filePath = "/x/a.md") {
  const live = docOf("one");
  const ydoc = copyOf(live);
  const provider = new FakeProvider();
  const copies = make();
  control(copies, ["a"]).sync();
  copies.track({ id: "a", filePath }, ydoc, provider);
  const restart = async (openIds = ["a"], back = live, nextInstallId?: string | null) => {
    copies.capture([{ id: "a", fileName: "a.md", filePath, ydoc }]);
    if (nextInstallId !== undefined) installId = nextInstallId;
    control(copies, openIds).sync();
    if (openIds.includes("a")) synced(copies, "a", back);
    await new Promise((done) => setTimeout(done, 0));
  };
  return { live, ydoc, provider, copies, restart };
}

describe("createWindowCopies", () => {
  it("says it still holds something until the server has it, so quitting can ask", async () => {
    const { live, ydoc, copies } = setup();
    expect(areCopiesPending()).toBe(false);
    type(ydoc, "typed ");
    copies.capture([{ id: "a", fileName: "a.md", filePath: "/x/a.md", ydoc }]);
    ydoc.destroy();
    expect(areCopiesPending()).toBe(true);
    control(copies, ["a"]).sync();
    synced(copies, "a", live);
    expect(areCopiesPending()).toBe(true);
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    await vi.waitFor(() => expect(areCopiesPending()).toBe(false));
  });

  it("does not count comments and chat the server had long before it went away", () => {
    const { ydoc, copies } = setup();
    const { ydoc: ctrl, provider, sync } = control(copies, ["a"]);
    sync();
    const chat = (id: string, timestamp: number) =>
      withBrowser(ctrl, () =>
        ctrl.getMap(Y_MAP_CHAT).set(id, { id, author: "user", text: id, timestamp }),
      );
    const old = Date.now() - 3_600_000;
    comment(ydoc, "old", { timestamp: old });
    chat("old", old);
    provider.emit("status", { status: "disconnected" });
    const capture = () =>
      copies.capture([{ id: "a", fileName: "a.md", filePath: "/x/a.md", ydoc }]);
    capture();
    expect(areCopiesPending()).toBe(false);

    chat("new", Date.now());
    capture();
    expect(areCopiesPending()).toBe(true);
  });

  it("counts a comment made while the server was away", () => {
    const { ydoc, copies } = setup();
    const { provider, sync } = control(copies, ["a"]);
    sync();
    provider.emit("status", { status: "disconnected" });
    comment(ydoc, "new", { timestamp: Date.now() });
    copies.capture([{ id: "a", fileName: "a.md", filePath: "/x/a.md", ydoc }]);
    expect(areCopiesPending()).toBe(true);
  });

  it("holds nothing after an ordinary restart", async () => {
    const { restart } = setup();
    await restart();
    expect(areCopiesPending()).toBe(false);
  });

  it("sends nothing and says nothing when nothing was typed", async () => {
    const { restart } = setup();
    await restart();
    expect(sent).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("does not take a moved cursor for an edit, even when the file changed too", async () => {
    const { ydoc, restart } = setup();
    withBrowser(ydoc, () => ydoc.getMap(Y_MAP_AWARENESS).set("selection", { from: 1, to: 2 }));
    await restart(["a"], docOf("changed outside"));
    expect(sent).toEqual([]);
  });

  it("sends text typed while the server was down, and reports where it went", async () => {
    const { ydoc, restart } = setup();
    type(ydoc, "typed ");
    answers = [{ status: 200, body: { kind: "backup", backupName: "b1" } }];
    await restart();
    expect(sent).toHaveLength(1);
    expect(Object.fromEntries(sent[0])).toMatchObject({ documentId: "a", part: "text" });
    expect(reports).toEqual([
      expect.objectContaining({ documentId: "a", text: { kind: "backup", backupName: "b1" } }),
    ]);
  });

  it("sends nothing for an edit the server has, saved or not", async () => {
    const { live, ydoc, provider, restart } = setup();
    type(ydoc, "typed ");
    provider.unsynced(0);
    withInternal(ydoc, () => ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_DIRTY, true));
    Y.applyUpdate(live, Y.encodeStateAsUpdate(ydoc));
    await restart();
    expect(sent).toEqual([]);
  });

  it("sends an unsaved edit a crash took from the server", async () => {
    const { ydoc, provider, restart } = setup();
    type(ydoc, "typed ");
    provider.unsynced(0);
    withInternal(ydoc, () => ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_DIRTY, true));
    await restart();
    expect(sent).toHaveLength(1);
  });

  it("keeps an edit through the count of 1 a refused reconnect reports", async () => {
    const { ydoc, provider, restart } = setup();
    type(ydoc, "typed ");
    provider.unsynced(1);
    await restart();
    expect(sent).toHaveLength(1);
  });

  it("asks only about the user's own pending comments", async () => {
    const { live, ydoc, restart } = setup();
    comment(ydoc, "there");
    comment(live, "there");
    comment(ydoc, "done", { status: "dismissed" });
    comment(ydoc, "claude", { author: "claude" });
    await restart();
    expect(sent).toEqual([]);
  });

  it("asks for a missing comment, without its text", async () => {
    const { ydoc, restart } = setup();
    comment(ydoc, "mine");
    answers = [{ status: 200, body: { added: 1, unplaced: 0, lost: 0 } }];
    await restart();
    expect(Object.fromEntries(sent[0])).toMatchObject({ part: "comments", mode: "tandem" });
    expect(reports).toEqual([
      expect.objectContaining({
        text: { kind: "nothing-lost" },
        comments: { added: 1, unplaced: 0, lost: 0 },
      }),
    ]);
  });

  it("sends the text of a document that did not come back", async () => {
    const { ydoc, restart } = setup();
    type(ydoc, "typed ");
    await restart([]);
    expect(sent).toHaveLength(1);
  });

  it("says that a comment made offline is lost when its document did not come back", async () => {
    const live = docOf("one");
    const ydoc = copyOf(live);
    const copies = make();
    const ctrl = control(copies, ["a"]);
    ctrl.sync();
    copies.track({ id: "a", filePath: "/x/a.md" }, ydoc, new FakeProvider());
    // The server had this one, and saved it with the file.
    comment(ydoc, "saved", { timestamp: Date.now() - 60_000 });
    // Received, but a crash can come before the save.
    comment(ydoc, "unsaved", { timestamp: Date.now() - 200 });
    ctrl.provider.emit("status", { status: "disconnected" });
    comment(ydoc, "offline", { timestamp: Date.now() + 1 });
    copies.capture([{ id: "a", fileName: "a.md", filePath: "/x/a.md", ydoc }]);
    control(copies, []).sync();
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(sent).toEqual([]);
    expect(reports[0]).toMatchObject({
      text: { kind: "nothing-lost" },
      comments: { added: 0, lost: 2 },
    });
  });

  it("sends the text of a document closed before it synced again", async () => {
    const { ydoc, copies } = setup();
    type(ydoc, "typed ");
    copies.capture([{ id: "a", fileName: "a.md", filePath: "/x/a.md", ydoc }]);
    const ctrl = control(copies, ["a"]);
    ctrl.sync();
    await new Promise((done) => setTimeout(done, 0));
    expect(sent).toEqual([]);
    withInternal(ctrl.ydoc, () =>
      ctrl.ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_OPEN_DOCUMENTS, []),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  it("still handles the next copy when a report throws", async () => {
    const { ydoc, restart } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    throwOnReport = 1;
    type(ydoc, "typed ");
    answers = [
      { status: 200, body: { kind: "backup", backupName: "b1" } },
      { status: 200, body: { kind: "backup", backupName: "b2" } },
    ];
    await restart();
    await restart();
    await vi.waitFor(() => expect(reports).toHaveLength(2));
  });

  it("leaves a scratchpad's text to the scratchpad recovery", async () => {
    const { ydoc, restart } = setup("upload://scratchpad/u/Scratchpad.md");
    type(ydoc, "typed ");
    await restart([]);
    expect(sent).toEqual([]);
  });

  it("asks again with the same id while the server is busy, not ready or gone", async () => {
    const { ydoc, restart } = setup();
    type(ydoc, "typed ");
    answers = [
      "unreachable",
      { status: 503 },
      { status: 409 },
      { status: 200, body: { kind: "backup", backupName: "b" } },
    ];
    await restart();
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map((q) => q.get("copyId"))).size).toBe(1);
    expect(reports).toHaveLength(1);
  });

  it("says so when the server refuses", async () => {
    const { ydoc, restart } = setup();
    type(ydoc, "typed ");
    comment(ydoc, "mine");
    answers = [{ status: 413 }, { status: 413 }];
    await restart();
    expect(sent.map((q) => q.get("part"))).toEqual(["text", "comments"]);
    expect(reports).toEqual([
      expect.objectContaining({
        text: { kind: "failed" },
        comments: { added: 0, unplaced: 0, lost: 1 },
      }),
    ]);
  });

  it("keeps the text while the comments wait, and gives up on the rest together", async () => {
    const { ydoc, restart } = setup();
    type(ydoc, "typed ");
    comment(ydoc, "mine");
    answers = [
      { status: 200, body: { kind: "backup", backupName: "b" } },
      ...Array.from({ length: 30 }, () => ({ status: 409 })),
    ];
    await restart();
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]).toMatchObject({ text: { kind: "backup" }, comments: { lost: 1 } });
  });

  it("still tries for the next document's text after the comments of one gave up", async () => {
    const copies = make();
    control(copies, ["a", "b"]).sync();
    const lives = [docOf("one"), docOf("two")];
    const [a, b] = lives.map(copyOf);
    copies.track({ id: "a", filePath: "/x/a.md" }, a, new FakeProvider());
    copies.track({ id: "b", filePath: "/x/b.md" }, b, new FakeProvider());
    comment(a, "mine");
    type(b, "typed ");
    comment(b, "too");
    answers = [
      ...Array.from({ length: 30 }, () => ({ status: 409 })),
      { status: 503 },
      "unreachable",
      { status: 200, body: { kind: "backup", backupName: "b" } },
      { status: 409 },
    ];
    copies.capture([
      { id: "a", fileName: "a.md", filePath: "/x/a.md", ydoc: a },
      { id: "b", fileName: "b.md", filePath: "/x/b.md", ydoc: b },
    ]);
    control(copies, ["a", "b"]).sync();
    synced(copies, "a", lives[0]);
    synced(copies, "b", lives[1]);
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    expect(reports[1]).toMatchObject({ text: { kind: "backup" }, comments: { lost: 1 } });
    expect(sent).toHaveLength(34);
  });

  it("reports the comments of a document that closed before they were sent", async () => {
    const { ydoc, restart } = setup();
    comment(ydoc, "mine");
    answers = [{ status: 404 }];
    await restart();
    expect(reports).toEqual([
      expect.objectContaining({ comments: { added: 0, unplaced: 0, lost: 1 } }),
    ]);
  });

  it("never sends one Tandem's text to another", async () => {
    for (const other of ["install-b", null]) {
      installId = "install-a";
      const { ydoc, restart } = setup();
      type(ydoc, "typed ");
      await restart(["a"], docOf("another"), other);
    }
    expect(sent).toEqual([]);
    expect(reports.map((r) => r.text.kind)).toEqual(["failed", "failed"]);
  });

  it("keeps a copy that was still waiting when the server restarted again", async () => {
    const { live, ydoc, copies } = setup();
    type(ydoc, "typed ");
    copies.capture([{ id: "a", fileName: "a.md", filePath: "/x/a.md", ydoc }]);
    copies.capture([]);
    control(copies, ["a"]).sync();
    synced(copies, "a", live);
    await new Promise((done) => setTimeout(done, 0));
    expect(sent).toHaveLength(1);
  });
});

describe("resendLostChat", () => {
  const NOW = 1_000_000_000;
  const row = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
    id,
    author: "user",
    text: id,
    timestamp: NOW + 1,
    read: false,
    ...over,
  });
  const ids = (doc: Y.Doc) => [...doc.getMap(Y_MAP_CHAT).keys()];
  const held = (rows: ChatMessage[]) => ({
    rows,
    documentNames: new Map([["d", " /home/me/plan.md "]]),
    since: NOW,
    installId: "install-a",
  });

  it("writes back only the user's unanswered messages from the outage", () => {
    const ctrl = new Y.Doc();
    withInternal(ctrl, () => ctrl.getMap(Y_MAP_CHAT).set("arrived", row("arrived")));
    const rows = [
      row("lost", { delivered: true, documentId: "d" }),
      row("arrived"),
      row("old", { timestamp: NOW - 10 * 60_000 }),
      row("answered"),
      row("acknowledged"),
      row("r1", { author: "claude", replyTo: "answered" }),
      row("r3", { author: "claude", replyTo: "lost", superseded: true }),
      row("r2", { author: "claude", replyTo: "acknowledged", inProgress: true }),
    ];
    resendLostChat(held(rows), ctrl);
    expect(ids(ctrl).sort()).toEqual(["acknowledged", "arrived", "lost"]);
    // Only what a window may write: the server undoes a row with more.
    expect(ctrl.getMap(Y_MAP_CHAT).get("lost")).toEqual(
      row("lost", { documentId: "d", noQuote: true }),
    );
    expect(ctrl.getMap(Y_MAP_CHAT_DOCUMENT_NAMES).get("d")).toBe("plan.md");
  });

  /** The user writes `text` in a window whose server went away, and it restarts. */
  function restartWithChat(opts: { nextInstallId: string }) {
    const copies = make();
    const old = control(copies, []);
    old.sync();
    old.provider.emit("status", { status: "disconnected" });
    // What a refused provider does before the rebuild: it must not reset the clock.
    old.provider.emit("status", { status: "connected" });
    withBrowser(old.ydoc, () =>
      old.ydoc.getMap(Y_MAP_CHAT).set("m", row("m", { timestamp: Date.now() })),
    );
    copies.capture([]);
    installId = opts.nextInstallId;
    const next = control(copies, []);
    next.sync();
    return ids(next.ydoc);
  }

  it("happens once the new control room has synced, for the same install only", () => {
    expect(restartWithChat({ nextInstallId: "install-a" })).toEqual(["m"]);
    installId = "install-a";
    expect(restartWithChat({ nextInstallId: "install-b" })).toEqual([]);
  });

  it("counts an answer the new server already has", () => {
    const ctrl = new Y.Doc();
    withInternal(ctrl, () =>
      ctrl
        .getMap(Y_MAP_CHAT)
        .set("r", row("r", { author: "claude", replyTo: "x", settles: ["asked"] })),
    );
    resendLostChat(held([row("asked")]), ctrl);
    expect(ids(ctrl)).toEqual(["r"]);
  });
});

describe("reportWindowCopy", () => {
  const base: WindowCopyReport = {
    copyId: "c",
    documentId: "a",
    fileName: "a.md",
    text: { kind: "nothing-lost" },
    comments: { added: 0, unplaced: 0, lost: 0 },
  };
  const viewBackups = vi.fn();
  const setActiveTabId = vi.fn();
  const push = vi.fn();
  const tabs = { tabs: [{ id: "s" }], setActiveTabId };
  /** What the user is shown, and its button. */
  function shown(over: Partial<WindowCopyReport>) {
    push.mockClear();
    reportWindowCopy({ ...base, ...over }, tabs, push, viewBackups);
    const [notification, action] = push.mock.calls[0];
    return { notification, action };
  }

  it("opens the version history, or the scratchpad, that holds the text", () => {
    const kept = shown({ text: { kind: "backup", backupName: "b" } });
    expect(kept.notification).toMatchObject({ type: "unsaved-edits-kept", severity: "warning" });
    kept.action.onClick();
    expect(viewBackups).toHaveBeenCalledWith("a");

    shown({ text: { kind: "scratchpad", documentId: "s" } }).action.onClick();
    expect(setActiveTabId).toHaveBeenCalledWith("s");
  });

  it("does not switch to a scratchpad that has been closed since", () => {
    setActiveTabId.mockClear();
    shown({ text: { kind: "scratchpad", documentId: "closed" } }).action.onClick();
    expect(setActiveTabId).not.toHaveBeenCalled();
    expect(push).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: "That scratchpad has been closed." }),
    );
  });

  it("says what came back and what did not", () => {
    const { notification, action } = shown({ comments: { added: 2, unplaced: 1, lost: 0 } });
    expect(notification.message).toBe(
      "Tandem restarted before it had received your latest comments on a.md. " +
        "2 comments were added back. " +
        "1 comment covered text that is gone, so it has no place in the document.",
    );
    expect(action).toBeUndefined();
    expect(shown({ text: { kind: "failed" } }).notification.severity).toBe("error");
  });
});

describe("yjsSync wiring", () => {
  const source = readFileSync("src/client/hooks/yjsSync.svelte.ts", "utf-8");

  it("captures before the rebuild destroys the old documents", () => {
    const rebuild = source.slice(source.indexOf("rebuild: (gen, rooms) => {"));
    const capture = rebuild.indexOf("windowCopies.capture(");
    expect(capture).toBeGreaterThan(-1);
    expect(capture).toBeLessThan(rebuild.indexOf("teardownAllTabs()"));
    expect(capture).toBeLessThan(rebuild.indexOf("bootstrapCleanup?.()"));
    // The new rooms are followed only from here on: `trackControl` earlier would
    // make `capture` read the new control room, and lose the chat in the old one.
    expect(capture).toBeLessThan(rebuild.indexOf("startBootstrap(gen, rooms)"));
    const making = source.slice(
      source.indexOf("const openRoom ="),
      source.indexOf("const pickActive ="),
    );
    expect(making).toContain("trackFirstSync(");
    expect(making).not.toContain("windowCopies");
  });
});
