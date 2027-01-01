import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock("../../src/client/actions/builtin.svelte.js", () => ({ createScratchpad: vi.fn() }));
vi.mock("../../src/client/actions/executor.js", () => ({ notifyUser: vi.fn() }));
vi.mock("../../src/client/editor/swap-caret.js", () => ({ focusLiveEditor: vi.fn() }));

import type { OpenTab } from "../../src/client/types";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants";
import { withBrowser } from "../../src/shared/origins";
import type { PublishedOwnerFields } from "../../src/shared/ownership-published";
import { scratchpadPath } from "../../src/shared/paths";

/** What the + button goes to: an unused scratchpad of the user's own, or a new one. */

type Synced = (e: { state: boolean }) => void;

// Which scratchpads are the user's is kept for the life of the page: a new page each time.
async function newPage() {
  vi.resetModules();
  const [own, go, actions, executor, caret, sync] = await Promise.all([
    import("../../src/client/tabs/own-scratchpads"),
    import("../../src/client/tabs/new-scratchpad"),
    import("../../src/client/actions/builtin.svelte.js"),
    import("../../src/client/actions/executor.js"),
    import("../../src/client/editor/swap-caret.js"),
    import("../../src/client/editor/first-sync"),
  ]);
  return { ...own, ...go, ...actions, ...executor, ...caret, ...sync };
}
let app: Awaited<ReturnType<typeof newPage>>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  app = await newPage();
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

function tab(id: string, filePath = scratchpadPath(id)): OpenTab {
  const ydoc = new Y.Doc();
  withBrowser(ydoc, () =>
    ydoc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]),
  );
  return { id, filePath, ydoc } as OpenTab;
}

/** The server's list of tabs. */
const list = (tabs: OpenTab[]) => app.noteTabs(tabs, true);

const made = (id: string) => app.noteScratchpadMade(Response.json({ data: { documentId: id } }));

function press(
  tabs: OpenTab[],
  activeTabId: string | null,
  more: { inSource?: string; owners?: [string, string][] } = {},
): string | null {
  const onTabSwitch = vi.fn();
  const ownerFields = new Map(
    (more.owners ?? []).map(([id, kind]) => [id, { owner: { kind } } as PublishedOwnerFields]),
  );
  app.goToBlankScratchpad(
    { tabs, activeTabId, isTabInSourceView: (id) => id === more.inSource, ownerFields },
    onTabSwitch,
  );
  return onTabSwitch.mock.calls[0]?.[0] ?? null;
}

describe("the + button", () => {
  it("makes a scratchpad when none is open", () => {
    const file = tab("file", "/home/you/notes.md");
    list([file]);
    expect(press([file], "file")).toBeNull();
    expect(app.createScratchpad).toHaveBeenCalledExactlyOnceWith({ announceBusy: true });
  });

  it("goes to an empty one that came back with the window", () => {
    const tabs = [tab("file", "/home/you/notes.md"), tab("pad")];
    list(tabs);
    expect(press(tabs, "file")).toBe("pad");
    expect(app.createScratchpad).not.toHaveBeenCalled();
  });

  it("says so, and gives the focus, when the one on screen is empty", () => {
    const tabs = [tab("first"), tab("second")];
    list(tabs);
    expect(press(tabs, "second")).toBeNull();
    expect(app.createScratchpad).not.toHaveBeenCalled();
    expect(app.focusLiveEditor).toHaveBeenCalledWith("second");
    expect(app.notifyUser).toHaveBeenCalledOnce();
  });

  it("never goes to one that somebody else opened meanwhile", () => {
    const file = tab("file", "/home/you/notes.md");
    list([file]);
    const tabs = [file, tab("claudes")];
    list(tabs);
    press(tabs, "file");
    expect(app.createScratchpad).toHaveBeenCalledOnce();
  });

  it("nor when it is the first tab after all were closed", () => {
    const file = tab("file", "/home/you/notes.md");
    list([file]);
    list([]);
    const tabs = [tab("claudes")];
    list(tabs);
    press(tabs, null);
    expect(app.createScratchpad).toHaveBeenCalledOnce();
  });

  it("nor when this window started with no document at all", () => {
    app.noteTabs([], false); // before the server's list
    list([]);
    const tabs = [tab("claudes")];
    list(tabs);
    press(tabs, null);
    expect(app.createScratchpad).toHaveBeenCalledOnce();
  });

  it.each<[string, (pad: OpenTab) => Parameters<typeof press>[2]]>([
    [
      "text",
      (pad) => {
        withBrowser(pad.ydoc, () => {
          const block = pad.ydoc.getXmlFragment("default").get(0) as Y.XmlElement;
          block.insert(0, [new Y.XmlText("Milk")]);
        });
        return {};
      },
    ],
    [
      "a comment",
      (pad) => {
        withBrowser(pad.ydoc, () => pad.ydoc.getMap(Y_MAP_ANNOTATIONS).set("a1", {}));
        return {};
      },
    ],
    ["a draft in source view", () => ({ inSource: "pad" })],
    ["another AI as its holder", () => ({ owners: [["pad", "opened"]] })],
  ])("doesn't take one with %s for empty", (_what, use) => {
    const pad = tab("pad");
    list([pad]);
    press([pad], "pad", use(pad));
    expect(app.createScratchpad).toHaveBeenCalledOnce();
  });

  it("takes one of the user's own with the default holder", () => {
    const tabs = [tab("pad"), tab("file", "/home/you/notes.md")];
    list(tabs);
    expect(press(tabs, "file", { owners: [["pad", "default"]] })).toBe("pad");
  });

  it("does nothing more while the one it asked for is on its way", async () => {
    const file = tab("file", "/home/you/notes.md");
    list([file]);
    await made("pad");
    press([file], "file");
    expect(app.createScratchpad).not.toHaveBeenCalled();
    expect(app.notifyUser).toHaveBeenCalledOnce(); // never a silent press

    // Open, and its content still to come.
    const pad = tab("pad");
    let synced: Synced = () => {};
    app.trackFirstSync(pad.ydoc, { on: (_event, fn) => (synced = fn) });
    list([file, pad]);
    expect(press([file, pad], "file")).toBeNull();
    expect(app.createScratchpad).not.toHaveBeenCalled();

    synced({ state: true });
    expect(press([file, pad], "file")).toBe("pad");
  });

  it("works again at once when that one was closed", async () => {
    const pad = tab("pad");
    list([pad]); // the tab can be here before the answer
    await made("pad");
    list([]);
    press([], null);
    expect(app.createScratchpad).toHaveBeenCalledOnce();
  });

  it("works again at once when that one was closed before its content came", async () => {
    const file = tab("file", "/home/you/notes.md");
    const pad = tab("pad");
    app.trackFirstSync(pad.ydoc, { on: () => {} });
    list([file]);
    await made("pad");
    list([file, pad]);
    list([file]);
    press([file], "file");
    expect(app.createScratchpad).toHaveBeenCalledOnce();
  });

  it("waits for the content of the document that took its place", async () => {
    const before = tab("pad");
    const after = tab("pad");
    let synced: Synced = () => {};
    app.trackFirstSync(before.ydoc, { on: () => {} });
    app.trackFirstSync(after.ydoc, { on: (_event, fn) => (synced = fn) });
    list([before]);
    await made("pad");
    list([after]);
    synced({ state: true });
    expect(app.scratchpadIsArriving()).toBe(false);
  });

  it("works again when that one never came", async () => {
    await made("pad");
    vi.advanceTimersByTime(6000);
    press([], null);
    expect(app.createScratchpad).toHaveBeenCalledOnce();
  });

  it("goes on when the server's answer has no id", async () => {
    await app.noteScratchpadMade(new Response("<html>"));
    press([], null);
    expect(app.createScratchpad).toHaveBeenCalledOnce();
  });
});
