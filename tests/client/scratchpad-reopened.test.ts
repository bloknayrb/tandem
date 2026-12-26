import type { HocuspocusProvider } from "@hocuspocus/provider";
import { flushSync } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  encodeHeldEdits,
  holdsEdits,
  isBlankFragment,
} from "../../src/client/hooks/scratchpad-recovery";
import {
  createScratchpadPersistence,
  type ScratchpadPersistence,
} from "../../src/client/hooks/useScratchpadPersistence.svelte";
import type { OpenTab } from "../../src/client/types";

/**
 * #2361: the server reopens scratchpads after a restart, from a session file
 * that can miss the last text typed here. That text must end up where the user
 * can see it, and must never replace, or be added to, what the server brought
 * back.
 */

const INSTALL = "aaaa1111";
const OLD = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const FRESH = "33333333-3333-4333-8333-333333333333";
const PERSIST_MS = 500;

const contentKey = (uuid: string) => `tandem:scratchpad:${INSTALL}:${uuid}`;
const keysOf = (kind: string) =>
  Object.keys(localStorage).filter((k) => k.includes(`:${kind}-`) && !k.endsWith(":held"));
const setAsideKeys = () => keysOf("set-aside");
const unsentKeys = () => keysOf("unsent");

function type(ydoc: Y.Doc, text: string): void {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  const fragment = ydoc.getXmlFragment("default");
  fragment.insert(fragment.length, [p]);
}

/** The Y.Doc the server would send: everything `from` held at this moment. */
function savedCopyOf(from: Y.Doc): Y.Doc {
  const room = new Y.Doc();
  Y.applyUpdate(room, Y.encodeStateAsUpdate(from));
  return room;
}

function tab(uuid: string, ydoc: Y.Doc, provider: HocuspocusProvider): OpenTab {
  return {
    id: `doc-${uuid}`,
    filePath: `upload://scratchpad/${uuid}/Scratchpad.md`,
    fileName: "Scratchpad.md",
    format: "markdown",
    readOnly: false,
    source: "upload",
    ydoc,
    provider,
  };
}

const running: ScratchpadPersistence[] = [];

/** One page load over these rooms. `sync()` delivers the server's state. */
function loadPage(rooms: Array<{ uuid: string; server: Y.Doc; ready?: boolean }>) {
  const syncs: Array<() => void> = [];
  const openScratchpad = vi.fn(async () => {});
  const tabs = rooms.map(({ uuid, server, ready = false }) => {
    const ydoc = new Y.Doc();
    const handlers = new Set<() => void>();
    syncs.push(() => {
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
      for (const fn of [...handlers]) fn();
    });
    if (ready) syncs[syncs.length - 1]();
    const provider = {
      synced: ready,
      on: (_event: string, fn: () => void) => handlers.add(fn),
      off: (_event: string, fn: () => void) => handlers.delete(fn),
    };
    return tab(uuid, ydoc, provider as unknown as HocuspocusProvider);
  });
  const persistence = createScratchpadPersistence(
    () => tabs,
    () => INSTALL,
    openScratchpad,
  );
  running.push(persistence);
  flushSync();
  return {
    persistence,
    openScratchpad,
    ydocs: tabs.map((t) => t.ydoc),
    sync: () => {
      for (const fn of syncs) fn();
    },
    syncOne: (i: number) => syncs[i](),
    text: (i = 0) => tabs[i].ydoc.getXmlFragment("default").toString(),
  };
}

/**
 * Type `saved`, let the server save, type `unsaved`, and stop. Returns the room
 * as the server reopens it; localStorage holds the browser's fuller copy.
 * What was stored before is put back after, or this page would recover it.
 */
function typeThenLoseServer(uuid: string, saved: string, unsaved: string | null): Y.Doc {
  const storedBefore = Object.entries({ ...localStorage });
  localStorage.clear();
  const page = loadPage([{ uuid, server: new Y.Doc() }]);
  page.sync();
  type(page.ydocs[0], saved);
  const room = savedCopyOf(page.ydocs[0]);
  if (unsaved !== null) type(page.ydocs[0], unsaved);
  vi.advanceTimersByTime(PERSIST_MS);
  page.persistence.destroy();
  for (const [key, value] of storedBefore) localStorage.setItem(key, value);
  return room;
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  for (const p of running.splice(0)) p.destroy();
  vi.useRealTimers();
  localStorage.clear();
});

describe("a scratchpad the server reopened", () => {
  it("is still kept in this browser when its new tab replaces the old one at once", () => {
    const provider = { synced: true, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;
    const current = new SvelteMap([["tab", tab(OLD, new Y.Doc(), provider)]]);
    const persistence = createScratchpadPersistence(
      () => [...current.values()],
      () => INSTALL,
      vi.fn(async () => {}),
    );
    running.push(persistence);
    flushSync();
    const fresh = new Y.Doc();
    current.set("tab", tab(OLD, fresh, provider));
    flushSync();
    type(fresh, "after the restart");
    vi.advanceTimersByTime(PERSIST_MS);
    expect(localStorage.getItem(contentKey(OLD))).toContain("after the restart");
  });

  it("does not take another open scratchpad's text when it is ready first", async () => {
    // After a restart the one on screen is in sync before its tab appears.
    const other = loadPage([{ uuid: OTHER, server: new Y.Doc() }]);
    other.sync();
    type(other.ydocs[0], "more");
    vi.advanceTimersByTime(PERSIST_MS);
    const stored = localStorage.getItem(contentKey(OTHER));
    expect(stored).toContain("more");
    other.persistence.destroy();

    const page = loadPage([
      { uuid: OLD, server: new Y.Doc(), ready: true },
      { uuid: OTHER, server: savedCopyOf(other.ydocs[0]) },
    ]);
    expect(page.text(0)).toBe("");
    expect(localStorage.getItem(contentKey(OTHER))).toBe(stored);
  });

  it("moves text the server never got to a scratchpad of its own", async () => {
    const room = typeThenLoseServer(OLD, "saved line", "typed too late");
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);

    expect(page.text()).toBe("<paragraph>saved line</paragraph>");
    expect(page.openScratchpad).toHaveBeenCalledTimes(1);

    const fresh = loadPage([
      { uuid: OLD, server: room },
      { uuid: FRESH, server: new Y.Doc() },
    ]);
    fresh.sync();
    expect(fresh.text(0)).toBe("<paragraph>saved line</paragraph>");
    expect(fresh.text(1)).toBe(
      "<paragraph>saved line</paragraph><paragraph>typed too late</paragraph>",
    );
    expect(setAsideKeys()).toEqual([]);
    expect(fresh.openScratchpad).not.toHaveBeenCalled();
  });

  it("does nothing when the server has it all", async () => {
    const room = typeThenLoseServer(OLD, "saved line", null);
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);

    expect(page.openScratchpad).not.toHaveBeenCalled();
    expect(setAsideKeys()).toEqual([]);
  });

  it("does nothing when the server has more than this browser", async () => {
    const room = typeThenLoseServer(OLD, "saved line", null);
    type(room, "added by Claude");
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);

    expect(page.openScratchpad).not.toHaveBeenCalled();
    expect(page.text()).toContain("added by Claude");
  });

  it("does nothing when the missing edits left the same text", async () => {
    const page1 = loadPage([{ uuid: OLD, server: new Y.Doc() }]);
    page1.sync();
    type(page1.ydocs[0], "saved line");
    const room = savedCopyOf(page1.ydocs[0]);
    page1.ydocs[0].getMap("elsewhere").set("k", 1);
    vi.advanceTimersByTime(PERSIST_MS);
    page1.persistence.destroy();

    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    expect(page.openScratchpad).not.toHaveBeenCalled();
  });

  it("sets aside a copy an older version wrote, which can't say what it holds", async () => {
    localStorage.setItem(contentKey(OLD), JSON.stringify(["an older copy"]));
    const room = new Y.Doc();
    type(room, "saved line");
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    expect(page.openScratchpad).toHaveBeenCalledTimes(1);
    expect(page.text()).toBe("<paragraph>saved line</paragraph>");
  });

  it("sets the text aside once for two windows, and once per page load", async () => {
    const room = typeThenLoseServer(OLD, "saved line", "typed too late");
    const first = loadPage([{ uuid: OLD, server: room }]);
    const second = loadPage([{ uuid: OLD, server: room }]);
    first.sync();
    second.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    expect(setAsideKeys()).toHaveLength(1);

    const later = loadPage([{ uuid: OLD, server: room }]);
    later.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    expect(later.openScratchpad).not.toHaveBeenCalled();
  });

  it("keeps both texts when the same scratchpad loses text twice", () => {
    for (const late of ["first loss", "second loss"]) {
      const room = typeThenLoseServer(OLD, "saved line", late);
      loadPage([{ uuid: OLD, server: room }]).sync();
      for (const p of running.splice(0)) p.destroy();
      localStorage.removeItem(contentKey(OLD));
    }
    const kept = setAsideKeys().map((k) => localStorage.getItem(k));
    expect(kept).toHaveLength(2);
    expect(kept.join()).toContain("first loss");
    expect(kept.join()).toContain("second loss");
  });

  it("leaves the stored copy alone until the server has answered", () => {
    typeThenLoseServer(OLD, "saved line", "typed too late");
    const page = loadPage([{ uuid: OLD, server: new Y.Doc() }]);
    type(page.ydocs[0], "typed before the sync");
    page.persistence.destroy();
    expect(localStorage.getItem(contentKey(OLD))).toContain("typed too late");
    expect(localStorage.getItem(unsentKeys()[0])).toContain("typed before the sync");
  });

  it("fills the new scratchpad once when two windows are open", async () => {
    const room = typeThenLoseServer(OLD, "saved line", "typed too late");
    const windows = [
      loadPage([{ uuid: OLD, server: room }]),
      loadPage([{ uuid: OLD, server: room }]),
    ];
    for (const w of windows) w.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    expect(windows.map((w) => w.openScratchpad.mock.calls.length)).toEqual([1, 0]);

    // Both see the new scratchpad empty and hold the same storage. Put it back
    // before the second, as if both had read it before either removed it.
    const [key] = setAsideKeys();
    const text = localStorage.getItem(key) ?? "";
    const server = new Y.Doc();
    const fresh = [FRESH, FRESH].map((uuid) => {
      localStorage.clear();
      localStorage.setItem(key, text);
      const page = loadPage([{ uuid, server }]);
      page.sync();
      return page.ydocs[0];
    });
    for (const ydoc of fresh) Y.applyUpdate(server, Y.encodeStateAsUpdate(ydoc));
    expect(server.getXmlFragment("default").toString()).toBe(
      "<paragraph>saved line</paragraph><paragraph>typed too late</paragraph>",
    );
  });

  it("keeps the copy, and says nothing, when there is no room to set it aside", async () => {
    const room = typeThenLoseServer(OLD, "saved line", "typed too late");
    const setItem = localStorage.setItem.bind(localStorage);
    const full = vi
      .spyOn(localStorage, "setItem")
      .mockImplementation((key: string, value: string) => {
        if (key.includes(":set-aside-")) throw new Error("QuotaExceededError");
        setItem(key, value);
      });
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    type(page.ydocs[0], "typed since");
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    full.mockRestore();

    expect(page.openScratchpad).not.toHaveBeenCalled();
    expect(localStorage.getItem(contentKey(OLD))).toContain("typed too late");
  });

  it("does not bring back text that was cleared while the page was closed", () => {
    const room = typeThenLoseServer(OLD, "saved line", null);
    const fragment = room.getXmlFragment("default");
    fragment.delete(0, fragment.length);
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    expect(page.text()).toBe("");
    expect(localStorage.getItem(contentKey(OLD))).toBeNull();
  });

  it("treats each reopened scratchpad on its own", async () => {
    const a = typeThenLoseServer(OLD, "saved A", "late A");
    const b = typeThenLoseServer(OTHER, "saved B", null);
    const page = loadPage([
      { uuid: OLD, server: a },
      { uuid: OTHER, server: b },
    ]);
    page.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    expect(page.openScratchpad).toHaveBeenCalledTimes(1);
    expect(setAsideKeys()).toHaveLength(1);
    expect(setAsideKeys()[0]).toContain(OLD);
  });
});

describe("two windows on one scratchpad while the server is down", () => {
  function twoWindows() {
    const room = new Y.Doc();
    type(room, "saved line");
    const pages = [
      loadPage([{ uuid: OLD, server: room }]),
      loadPage([{ uuid: OLD, server: room }]),
    ];
    for (const p of pages) p.sync();
    vi.advanceTimersByTime(PERSIST_MS);
    type(pages[0].ydocs[0], "typed in the first window");
    vi.advanceTimersByTime(PERSIST_MS);
    return pages;
  }

  it("a click in one doesn't replace what was typed in the other", () => {
    const [, second] = twoWindows();
    second.ydocs[0].getMap("userAwareness").set("selection", 1);
    vi.advanceTimersByTime(PERSIST_MS);
    expect(localStorage.getItem(contentKey(OLD))).toContain("typed in the first window");
    expect(unsentKeys()).toEqual([]);
  });

  it("keeps the text of both, and drops the extra copy once they agree", () => {
    const [first, second] = twoWindows();
    type(second.ydocs[0], "typed in the second window");
    vi.advanceTimersByTime(PERSIST_MS);
    expect(localStorage.getItem(contentKey(OLD))).toContain("typed in the first window");
    expect(localStorage.getItem(unsentKeys()[0])).toContain("typed in the second window");

    Y.applyUpdate(second.ydocs[0], Y.encodeStateAsUpdate(first.ydocs[0]));
    vi.advanceTimersByTime(PERSIST_MS);
    expect(localStorage.getItem(contentKey(OLD))).toContain("typed in the second window");
    expect(unsentKeys()).toEqual([]);
  });
});

describe("what a second window typed and never sent", () => {
  async function bothTypedThenRestart() {
    const room = new Y.Doc();
    type(room, "saved line");
    const pages = [1, 2].map(() => loadPage([{ uuid: OLD, server: room }]));
    for (const p of pages) p.sync();
    type(pages[0].ydocs[0], "from the first");
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    type(pages[1].ydocs[0], "from the second");
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    for (const p of pages) p.persistence.destroy();
    return room;
  }

  it("is set aside too when the scratchpad reopens", async () => {
    const room = await bothTypedThenRestart();
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    expect(page.openScratchpad).toHaveBeenCalledTimes(2);
    const kept = setAsideKeys().map((k) => localStorage.getItem(k));
    expect(kept.join()).toContain("from the first");
    expect(kept.join()).toContain("from the second");
    expect(unsentKeys()).toEqual([]);
  });

  it("does not fill a new scratchpad while its own is still open", () => {
    const room = new Y.Doc();
    type(room, "saved line");
    const key = `tandem:scratchpad:${INSTALL}:unsent-${OLD}-${OTHER}`;
    const page = loadPage([
      { uuid: OLD, server: room },
      { uuid: FRESH, server: new Y.Doc() },
    ]);
    localStorage.setItem(key, JSON.stringify(["another window's text"]));
    page.syncOne(1);
    expect(page.text(1)).toBe("");
    expect(localStorage.getItem(key)).not.toBeNull();
  });

  it("fills one when its own scratchpad is gone", () => {
    localStorage.setItem(
      `tandem:scratchpad:${INSTALL}:unsent-${OLD}-${OTHER}`,
      JSON.stringify(["never sent"]),
    );
    const page = loadPage([{ uuid: FRESH, server: new Y.Doc() }]);
    page.sync();
    expect(page.text()).toBe("<paragraph>never sent</paragraph>");
    expect(unsentKeys()).toEqual([]);
  });
});

describe("the close warning and the record of held edits", () => {
  it("warns as soon as a reopened scratchpad has synced", () => {
    const room = new Y.Doc();
    type(room, "saved line");
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    expect(page.persistence.hasUnsavedContent(OLD)).toBe(true);
  });

  it("doesn't leave an old record beside new text when storage fills up", async () => {
    const page = loadPage([{ uuid: OLD, server: new Y.Doc() }]);
    page.sync();
    type(page.ydocs[0], "saved line");
    const room = savedCopyOf(page.ydocs[0]);
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    const setItem = localStorage.setItem.bind(localStorage);
    const full = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (key.endsWith(":held")) throw new Error("QuotaExceededError");
      setItem(key, value);
    });
    type(page.ydocs[0], "typed too late");
    await vi.advanceTimersByTimeAsync(PERSIST_MS);
    full.mockRestore();
    page.persistence.destroy();

    const after = loadPage([{ uuid: OLD, server: room }]);
    after.sync();
    expect(localStorage.getItem(setAsideKeys()[0])).toContain("typed too late");
  });
});

describe("a scratchpad with an image and no text", () => {
  it("is not replaced by recovered text, and warns on close", () => {
    localStorage.setItem(contentKey(OTHER), JSON.stringify(["unrelated text"]));
    localStorage.setItem(contentKey("latest"), OTHER);
    const room = new Y.Doc();
    room.getXmlFragment("default").insert(0, [new Y.XmlElement("image")]);
    const page = loadPage([{ uuid: OLD, server: room }]);
    page.sync();
    vi.advanceTimersByTime(PERSIST_MS);

    expect(page.text()).toBe("<image></image>");
    expect(page.persistence.hasUnsavedContent(OLD)).toBe(true);
  });
});

describe("isBlankFragment", () => {
  const withBlocks = (...blocks: Y.XmlElement[]) => {
    const fragment = new Y.Doc().getXmlFragment("default");
    fragment.insert(0, blocks);
    return fragment;
  };

  it("is true for nothing and for empty paragraphs", () => {
    expect(isBlankFragment(withBlocks())).toBe(true);
    const typedAndDeleted = new Y.XmlElement("paragraph");
    typedAndDeleted.insert(0, [new Y.XmlText("")]);
    expect(isBlankFragment(withBlocks(new Y.XmlElement("paragraph"), typedAndDeleted))).toBe(true);
  });

  it("is false for a rule, a heading, a line break and an embed", () => {
    expect(isBlankFragment(withBlocks(new Y.XmlElement("horizontalRule")))).toBe(false);
    expect(isBlankFragment(withBlocks(new Y.XmlElement("heading")))).toBe(false);
    const broken = new Y.XmlElement("paragraph");
    broken.insert(0, [new Y.XmlElement("hardBreak")]);
    expect(isBlankFragment(withBlocks(broken))).toBe(false);
    const embed = new Y.XmlText();
    embed.insertEmbed(0, new Y.XmlElement("hardBreak"));
    const inline = new Y.XmlElement("paragraph");
    inline.insert(0, [embed]);
    expect(isBlankFragment(withBlocks(inline))).toBe(false);
  });
});

describe("holdsEdits", () => {
  it("counts an unreadable record as not held, so the copy is set aside", () => {
    expect(holdsEdits(new Y.Doc(), "not base64!")).toBe(false);
  });

  it("compares per author, not by total", () => {
    const a = new Y.Doc();
    type(a, "short");
    const b = new Y.Doc();
    type(b, "a much longer line from someone else");
    expect(holdsEdits(b, encodeHeldEdits(a))).toBe(false);
  });
});
