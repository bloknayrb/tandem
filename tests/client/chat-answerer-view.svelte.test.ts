// @vitest-environment happy-dom

/**
 * Who answers chat, as the window shows it
 * (`hooks/useChatAnswererView.svelte.ts`), against a stand-in read of the
 * switch and stand-in window state. The rules it composes
 * (`localChatSettingFor`, `withLocalModel`, `composerLine`) are real and have
 * their own tables; this file is about what the view feeds them, the notice
 * announcement's timing and the two store triggers.
 *
 * The store's triggers are spies: the real ones keep module-level state and
 * start a read of the server. What this cannot see is whether `App.svelte`
 * hands in the right state; that is pinned as text in
 * `app-chat-answerer-wiring.test.ts`.
 */
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  read: null as unknown,
  noteCtrlSynced: vi.fn<(doc: unknown) => void>(),
  noteHeld: vi.fn<(held: boolean) => void>(),
  noteNoticeRowArrived: vi.fn<() => void>(),
}));
vi.mock("../../src/client/hooks/useChatAnswerer.svelte", async (orig) => ({
  ...(await orig<typeof import("../../src/client/hooks/useChatAnswerer.svelte")>()),
  createChatAnswerer: () => mocks.read,
  noteCtrlSynced: mocks.noteCtrlSynced,
  noteHeld: mocks.noteHeld,
  noteNoticeRowArrived: mocks.noteNoticeRowArrived,
}));

import * as Y from "yjs";
import type { ChatAnswererView } from "../../src/client/hooks/useChatAnswererView.svelte";
import { withLocalModel } from "../../src/client/ownership/local-model-line";
import { composerLine } from "../../src/client/ownership/owner-view";
import type { ChatMessage } from "../../src/shared/types";
import Harness from "./fixtures/ChatAnswererViewHarness.svelte";

const cleanups: Array<() => void> = [];

function initial() {
  return {
    // The read of the switch.
    status: "pending" as "pending" | "known" | "failed",
    answerer: "claude" as "claude" | "local",
    localModelState: "usable" as string,
    runGeneration: null as string | null,
    sentLocal: new Set<string>() as ReadonlySet<string>,
    // The window.
    held: false,
    heldKnown: true,
    aiOff: false,
    activeTabId: "doc-1" as string | null,
    bootstrapYdoc: null as Y.Doc | null,
    ctrlInitialSyncComplete: false,
  };
}

function setup(over: Partial<ReturnType<typeof initial>> = {}) {
  const s = $state({ ...initial(), ...over });
  mocks.read = {
    get status() {
      return s.status;
    },
    get known() {
      return s.status === "known";
    },
    get answerer() {
      return s.answerer;
    },
    get localModelState() {
      return s.localModelState;
    },
    get runGeneration() {
      return s.runGeneration;
    },
    get sentLocal() {
      return s.sentLocal;
    },
  };
  let view!: ChatAnswererView;
  // Mounted in a host component: the view registers an `onDestroy`.
  const host = mount(Harness, {
    target: document.body,
    props: {
      deps: {
        yjsSync: {
          get activeTabId() {
            return s.activeTabId;
          },
          ownershipSummary: null,
          chatOwners: new Map(),
          get bootstrapYdoc() {
            return s.bootstrapYdoc;
          },
          get ctrlInitialSyncComplete() {
            return s.ctrlInitialSyncComplete;
          },
        },
        aiReadiness: {
          get launcherHeldForLocalModel() {
            return s.held;
          },
          get launcherHeldKnown() {
            return s.heldKnown;
          },
        },
        aiOff: () => s.aiOff,
        activeOwnerFields: () => undefined,
      },
      onView: (v: ChatAnswererView) => {
        view = v;
      },
    },
  });
  const stop = () => void unmount(host);
  flushSync();
  cleanups.push(stop);
  return { s, view };
}

const row = (text: string) => ({ text }) as ChatMessage;

beforeEach(() => {
  mocks.noteCtrlSynced.mockReset();
  mocks.noteHeld.mockReset();
  mocks.noteNoticeRowArrived.mockReset();
});
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.useRealTimers();
});

describe("the local period", () => {
  it("a known read wins over the held flag, both ways", () => {
    const { s, view } = setup({ status: "known", answerer: "claude", held: true });
    expect(view.localPeriodNow).toBe(false);
    s.answerer = "local";
    s.held = false;
    expect(view.localPeriodNow).toBe(true);
  });

  it("follows the held flag while the read is not known", () => {
    const { s, view } = setup({ status: "pending", answerer: "local" });
    expect(view.localPeriodNow).toBe(false);
    s.held = true;
    expect(view.localPeriodNow).toBe(true);
    s.status = "failed";
    expect(view.localPeriodNow).toBe(true);
  });
});

describe("the local period, or not known", () => {
  it("is null only while neither the read nor the launcher poll answers", () => {
    const { s, view } = setup({ status: "failed", held: true });
    expect(view.localPeriodKnown).toBe(true);
    // A page that may not read who answers: the poll alone says it was switched back.
    s.held = false;
    expect(view.localPeriodKnown).toBe(false);
    s.heldKnown = false;
    expect(view.localPeriodKnown).toBeNull();
    s.status = "known";
    s.answerer = "local";
    expect(view.localPeriodKnown).toBe(true);
  });
});

describe("the pill's local label", () => {
  it("names a usable local model, an unusable one, and nothing out of the local period", () => {
    const { s, view } = setup({ status: "known", answerer: "local" });
    expect(view.localChatSetting).toBe("local");
    s.localModelState = "missing";
    expect(view.localChatSetting).toBe("unusable");
    s.answerer = "claude";
    expect(view.localChatSetting).toBeNull();
  });

  it("reads the held flag while the read is not known", () => {
    const { s, view } = setup();
    expect(view.localChatSetting).toBeNull();
    s.held = true;
    expect(view.localChatSetting).toBe("local");
  });
});

describe("the pickup row's inputs", () => {
  it("carry the read's run, its sent set, whether it is known local, and the licence", () => {
    const sent = new Set(["m1"]);
    const { s, view } = setup({ runGeneration: "run-1", sentLocal: sent });
    expect(view.localPickupInputs).toEqual({
      runGeneration: "run-1",
      sentLocal: sent,
      readKnownLocal: false,
      aiOff: false,
    });
    s.status = "known";
    s.answerer = "local";
    s.aiOff = true;
    expect(view.localPickupInputs).toMatchObject({ readKnownLocal: true, aiOff: true });
    // A held flag is not a known read.
    s.status = "pending";
    s.held = true;
    expect(view.localPickupInputs.readKnownLocal).toBe(false);
  });

  it("stay one object between changes", () => {
    const { s, view } = setup();
    const first = view.localPickupInputs;
    expect(view.localPickupInputs).toBe(first);
    s.runGeneration = "run-2";
    expect(view.localPickupInputs).not.toBe(first);
    expect(view.localPickupInputs.runGeneration).toBe("run-2");
  });
});

describe("the line above the composer", () => {
  it("is what the rules give for the same inputs, and follows each of them", () => {
    const { s, view } = setup({ status: "known", answerer: "local" });
    const expected = () =>
      withLocalModel(
        composerLine(undefined, null, new Map()),
        mocks.read as never,
        view.localChatSetting,
        s.aiOff,
        s.activeTabId !== null,
      );
    expect(view.ownerComposerLine).toEqual(expected());
    s.activeTabId = null;
    expect(view.ownerComposerLine).toEqual(expected());
    s.localModelState = "missing";
    expect(view.ownerComposerLine).toEqual(expected());
    s.aiOff = true;
    expect(view.ownerComposerLine).toEqual(expected());
  });
});

describe("the notice announcement", () => {
  beforeEach(() => vi.useFakeTimers());

  it("is cleared at once, then set to the latest row's text after 100 ms", async () => {
    const { view } = setup();
    view.announceNoticeRows([row("first"), row("latest")]);
    // Every write is deferred: nothing changes in the caller's frame.
    expect(mocks.noteNoticeRowArrived).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(mocks.noteNoticeRowArrived).toHaveBeenCalledTimes(1);
    expect(view.noticeAnnouncement).toBe("");
    vi.advanceTimersByTime(99);
    expect(view.noticeAnnouncement).toBe("");
    vi.advanceTimersByTime(1);
    expect(view.noticeAnnouncement).toBe("latest");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("announces an identical second notice again", async () => {
    const { view } = setup();
    view.announceNoticeRows([row("same")]);
    await Promise.resolve();
    vi.advanceTimersByTime(100);
    expect(view.noticeAnnouncement).toBe("same");
    view.announceNoticeRows([row("same")]);
    await Promise.resolve();
    expect(view.noticeAnnouncement).toBe("");
    vi.advanceTimersByTime(100);
    expect(view.noticeAnnouncement).toBe("same");
  });

  it("a second notice within the wait replaces the first: one timer, one text", async () => {
    const { view } = setup();
    view.announceNoticeRows([row("one")]);
    await Promise.resolve();
    vi.advanceTimersByTime(50);
    view.announceNoticeRows([row("two")]);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(99);
    expect(view.noticeAnnouncement).toBe("");
    vi.advanceTimersByTime(1);
    expect(view.noticeAnnouncement).toBe("two");
  });

  it("an empty batch announces nothing", async () => {
    const { view } = setup();
    view.announceNoticeRows([]);
    await Promise.resolve();
    vi.advanceTimersByTime(100);
    expect(view.noticeAnnouncement).toBe("");
  });

  it("the window's teardown clears a waiting announcement", async () => {
    const { view } = setup();
    view.announceNoticeRows([row("late")]);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    for (const stop of cleanups.splice(0)) stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the store's triggers", () => {
  it("tells the store the held flag at once and on each change", () => {
    const { s } = setup({ held: true });
    expect(mocks.noteHeld.mock.calls).toEqual([[true]]);
    s.held = false;
    flushSync();
    expect(mocks.noteHeld.mock.calls).toEqual([[true], [false]]);
  });

  it("tells the store the control document only once it has synced", () => {
    const { s } = setup();
    expect(mocks.noteCtrlSynced).not.toHaveBeenCalled();
    const doc = new Y.Doc();
    s.bootstrapYdoc = doc;
    flushSync();
    expect(mocks.noteCtrlSynced).not.toHaveBeenCalled();
    s.ctrlInitialSyncComplete = true;
    flushSync();
    expect(mocks.noteCtrlSynced).toHaveBeenCalledTimes(1);
    expect(mocks.noteCtrlSynced.mock.calls[0][0]).toBe(doc);
    // A new control document (a reconnect) is told too.
    const next = new Y.Doc();
    s.bootstrapYdoc = next;
    flushSync();
    expect(mocks.noteCtrlSynced.mock.calls.at(-1)?.[0]).toBe(next);
  });

  it("runs each trigger untracked: state the store reads does not re-run the effect", () => {
    const extra = $state({ n: 0 });
    mocks.noteHeld.mockImplementation(() => {
      void extra.n;
    });
    mocks.noteCtrlSynced.mockImplementation(() => {
      void extra.n;
    });
    setup({ bootstrapYdoc: new Y.Doc(), ctrlInitialSyncComplete: true });
    expect(mocks.noteHeld).toHaveBeenCalledTimes(1);
    expect(mocks.noteCtrlSynced).toHaveBeenCalledTimes(1);
    extra.n++;
    flushSync();
    expect(mocks.noteHeld).toHaveBeenCalledTimes(1);
    expect(mocks.noteCtrlSynced).toHaveBeenCalledTimes(1);
  });
});
