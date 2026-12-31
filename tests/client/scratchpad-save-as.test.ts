/**
 * Save As makes a file of a scratchpad: its text is no longer unsaved, so the
 * browser's copy of it goes, or the next new scratchpad starts with it. The copy
 * is there against lost work, so every way the file may lack some text keeps it.
 */
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { encodeHeldEdits } from "../../src/client/hooks/scratchpad-recovery";
import { heldEditsKey, writeCopy } from "../../src/client/hooks/scratchpad-storage";
import { trackUnsentChanges } from "../../src/client/hooks/unsent-changes.svelte";
import { createScratchpadPersistence } from "../../src/client/hooks/useScratchpadPersistence.svelte";
import type { OpenTab } from "../../src/client/types";
import { withBrowser } from "../../src/shared/origins";
import { reactiveCell } from "../helpers/reactive-cell.svelte";

const UUID = "11111111-1111-4111-8111-111111111111";
const NEXT = "22222222-2222-4222-8222-222222222222";
const PREFIX = "tandem:scratchpad:aaaa1111:";
const COPY = PREFIX + UUID;
const LATEST = `${PREFIX}latest`;

/** A provider whose events the test sends. */
function fakeProvider(synced: boolean) {
  const handlers = new Map<string, Set<(e: never) => void>>();
  const provider = {
    synced,
    on: (event: string, fn: (e: never) => void) => {
      handlers.set(event, (handlers.get(event) ?? new Set()).add(fn));
    },
    off: (event: string, fn: (e: never) => void) => handlers.get(event)?.delete(fn),
  };
  return {
    provider: provider as unknown as HocuspocusProvider,
    emit: (event: string, data: object = {}) => {
      for (const fn of [...(handlers.get(event) ?? [])]) fn(data as never);
    },
  };
}

function scratchpad(uuid: string, ydoc: Y.Doc, provider: HocuspocusProvider): OpenTab {
  return {
    id: `doc-${uuid}`,
    filePath: `upload://scratchpad/${uuid}/Scratchpad.md`,
    fileName: "Scratchpad.md",
    format: "md",
    readOnly: false,
    source: "upload",
    ydoc,
    provider,
  };
}

function type(ydoc: Y.Doc, text: string): void {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  withBrowser(ydoc, () => ydoc.getXmlFragment("default").push([p]));
}

const bodyOf = (ydoc: Y.Doc) => ydoc.getXmlFragment("default").toString();
const store = () => vi.advanceTimersByTime(500);
const docs: Y.Doc[] = [];
let stop: (() => void) | undefined;

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  stop?.();
  stop = undefined;
  for (const doc of docs.splice(0)) doc.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

function open(uuid: string, synced = true) {
  const ydoc = new Y.Doc();
  docs.push(ydoc);
  const { provider, emit } = fakeProvider(synced);
  trackUnsentChanges(ydoc, provider as never);
  return { ydoc, emit, tab: scratchpad(uuid, ydoc, provider) };
}

function harness(synced = true) {
  const pad = open(UUID, synced);
  const tabs = reactiveCell([pad.tab]);
  const persistence = createScratchpadPersistence(
    () => tabs.value,
    () => "aaaa1111",
  );
  stop = persistence.destroy;
  flushSync();
  const show = (next: OpenTab[]) => {
    tabs.value = next;
    flushSync();
  };
  return {
    ...pad,
    persistence,
    show,
    /** The server has everything typed here. */
    received: () => {
      pad.emit("unsyncedChanges", { number: 0 });
      flushSync();
    },
    /** What the broadcast after a finished Save As does to the tab. */
    saveAs: () => show([{ ...pad.tab, filePath: "/notes/a.md", fileName: "a.md", source: "file" }]),
  };
}

const closingAsks = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

describe("a scratchpad that Save As wrote to a file", () => {
  it("leaves nothing for the next scratchpad", () => {
    const { ydoc, received, saveAs, show, persistence } = harness();
    type(ydoc, "saved text");
    store();
    received();
    expect(localStorage.getItem(COPY)).toContain("saved text");
    expect(closingAsks()).toBe(true);

    saveAs();
    expect(Object.keys(localStorage)).toEqual([]);
    expect(persistence.hasUnsavedContent(UUID)).toBe(false);
    expect(closingAsks()).toBe(false);

    const next = open(NEXT);
    show([next.tab]);
    expect(bodyOf(next.ydoc)).toBe("");
  });

  it("drops the write that was still waiting, and stores nothing typed later", () => {
    const { ydoc, received, saveAs } = harness();
    type(ydoc, "saved text");
    received();
    saveAs();
    store();
    type(ydoc, "more");
    store();
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it("keeps the copy until the server has the text", () => {
    const { ydoc, received, saveAs, persistence } = harness();
    type(ydoc, "saved text");
    store();
    received();
    type(ydoc, "typed during the save");
    saveAs();
    expect(localStorage.getItem(COPY)).toContain("saved text");
    store();
    expect(localStorage.getItem(COPY)).toContain("typed during the save");
    expect(persistence.hasUnsavedContent(UUID)).toBe(false);

    received();
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it("keeps it when the window goes before the server has the text", () => {
    const { ydoc, saveAs, persistence } = harness();
    type(ydoc, "never sent");
    saveAs();
    persistence.destroy();
    expect(localStorage.getItem(COPY)).toContain("never sent");
  });

  it("closed before the server has the text, keeps the copy and stops warning", () => {
    const { ydoc, saveAs, show, persistence } = harness();
    type(ydoc, "never sent");
    saveAs();
    show([]);
    expect(localStorage.getItem(COPY)).toContain("never sent");
    expect(persistence.hasUnsavedContent(UUID)).toBe(false);
    expect(closingAsks()).toBe(false);
  });

  it("keeps the copy, and the tail not yet stored, when the tab only disappears", () => {
    const { ydoc, received, show } = harness();
    type(ydoc, "unsaved text");
    received();
    show([]);
    expect(localStorage.getItem(COPY)).toContain("unsaved text");
    expect(localStorage.getItem(LATEST)).toBe(UUID);
  });

  it("keeps it when a restarted server brings the scratchpad back as another document", () => {
    const { ydoc, received, show } = harness();
    type(ydoc, "unsaved text");
    store();
    received();
    const again = open(UUID, false);
    show([again.tab]);
    expect(localStorage.getItem(COPY)).toContain("unsaved text");
  });

  it("keeps text only another window typed", () => {
    const { ydoc, received, saveAs } = harness();
    type(ydoc, "saved text");
    store();
    received();
    const other = new Y.Doc();
    docs.push(other);
    type(other, "typed over there");
    const theirs = `${PREFIX}unsent-${UUID}-other`;
    writeCopy(theirs, { blocks: '["typed over there"]', held: encodeHeldEdits(other) });
    writeCopy(COPY, { blocks: '["typed over there"]', held: encodeHeldEdits(other) });

    saveAs();
    expect(localStorage.getItem(theirs)).toContain("typed over there");
    expect(localStorage.getItem(COPY)).toContain("typed over there");
    expect(localStorage.getItem(LATEST)).toBe(UUID);
  });

  it("before the first sync, neither fills the file from the copy nor deletes it", () => {
    writeCopy(COPY, { blocks: '["older text"]', held: null });
    const { ydoc, emit, saveAs } = harness(false);
    saveAs();
    expect(localStorage.getItem(COPY)).toContain("older text");
    emit("synced");
    expect(bodyOf(ydoc)).toBe("");
    expect(localStorage.getItem(COPY)).toContain("older text");
  });
});

it("a copy that can't be replaced keeps its record of edits", () => {
  writeCopy(COPY, { blocks: '["old"]', held: "record" });
  // On the instance: happy-dom's `localStorage` never calls a spy on the prototype.
  const setItem = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (value.includes("new")) throw new DOMException("full", "QuotaExceededError");
    setItem(key, value);
  });
  expect(writeCopy(COPY, { blocks: '["new"]', held: "newer record" })).toBe(false);
  expect(localStorage.getItem(COPY)).toBe('["old"]');
  expect(localStorage.getItem(heldEditsKey(COPY))).toBe("record");
});
