// @vitest-environment happy-dom

/**
 * The one-document windows (Version history, Compare, Export comments): one at
 * a time, never over another surface, fixed to the document they opened for,
 * and closed when that document's tab goes away.
 */

import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDocumentModals } from "../../src/client/hooks/useDocumentModals.svelte.js";
import type { CommentsExportSnapshot } from "../../src/client/panels/comments-export.js";
import type { OpenTab } from "../../src/client/types.js";
import type { TandemNotification } from "../../src/shared/types.js";

const tab = (id: string) => ({ id, fileName: `${id}.md`, format: "md", source: "file" }) as OpenTab;
const SNAPSHOT = { items: [] } as unknown as CommentsExportSnapshot;

let dispose: (() => void) | undefined;
afterEach(() => dispose?.());

function setup() {
  const state = $state({
    tabs: [tab("a"), tab("b")],
    active: "a",
    blocked: false,
    source: null as string | null,
  });
  const captureComments = vi.fn<(name: string) => CommentsExportSnapshot | null>(() => SNAPSHOT);
  const push = vi.fn<(n: TandemNotification) => void>();
  let modals!: ReturnType<typeof createDocumentModals>;
  dispose = $effect.root(() => {
    modals = createDocumentModals({
      getTabs: () => state.tabs,
      getActiveTabId: () => state.active,
      isBlocked: () => state.blocked,
      isInSourceView: (id) => state.source === id,
      captureComments,
      push,
    });
  });
  flushSync();
  return { state, modals, captureComments, push };
}

describe("createDocumentModals", () => {
  it("opens one window at a time", () => {
    const { modals } = setup();
    modals.openCommentsExport("a");
    expect(modals.commentsExport).toBe(SNAPSHOT);
    modals.openVersionHistory("a");
    modals.openCompare("a");
    expect(modals.versionHistoryDocId).toBeNull();
    expect(modals.compareDocId).toBeNull();
    modals.close();
    expect(modals.anyOpen).toBe(false);
    modals.openVersionHistory("a");
    expect(modals.fileName).toBe("a.md");
  });

  it("never opens Compare over source view, whose stale draft would undo its Reload", () => {
    const { state, modals } = setup();
    state.source = "a";
    modals.openCompare("a");
    expect(modals.anyOpen).toBe(false);
    state.source = null;
    modals.openCompare("a");
    expect(modals.compareTab?.id).toBe("a");
  });

  it("makes a .pmd copy of any tab, but not of a draft only source view holds", () => {
    const { state, modals, push } = setup();
    state.source = "b";
    modals.openPmdCopy("b");
    expect(modals.anyOpen).toBe(false);
    expect(push).toHaveBeenCalledOnce();
    modals.openPmdCopy("a");
    expect(modals.pmdCopyTab?.id).toBe("a");
    modals.close();
    state.source = null;
    modals.openPmdCopy("b");
    expect(modals.pmdCopyTab?.id).toBe("b");
  });

  it("says why no .pmd copy can be made of another kind of document", () => {
    const { state, modals, push } = setup();
    state.tabs = [
      { ...tab("a"), format: "txt" },
      { ...tab("b"), source: "upload" },
    ];
    modals.openPmdCopy("a");
    expect(modals.anyOpen).toBe(false);
    expect(push.mock.calls[0][0].message).toContain("Only a Markdown document");
    modals.openPmdCopy("b");
    expect(modals.pmdCopyTab?.id).toBe("b");
  });

  it("exports only the active document, which is the one it reads", () => {
    const { state, modals, captureComments } = setup();
    state.tabs = [tab("a"), tab("b")];
    state.active = "a";
    modals.openCommentsExport("b");
    expect(modals.anyOpen).toBe(false);
    expect(captureComments).not.toHaveBeenCalled();
  });

  it("stays shut over another surface", () => {
    const { state, modals } = setup();
    state.blocked = true;
    modals.openVersionHistory("a");
    modals.openCompare("a");
    modals.openCommentsExport("a");
    expect(modals.anyOpen).toBe(false);
  });

  it("keeps the export it opened when the active tab changes, and closes with its tab", () => {
    const { state, modals, captureComments } = setup();
    modals.openCommentsExport("a");
    state.active = "b";
    flushSync();
    expect(modals.commentsExport).toBe(SNAPSHOT);
    expect(captureComments).toHaveBeenCalledTimes(1);
    state.tabs = [tab("b")];
    flushSync();
    expect(modals.anyOpen).toBe(false);
  });

  it("says why it can't open: source view, a closed document, an editor still catching up", () => {
    const { state, modals, captureComments, push } = setup();
    state.source = "a";
    modals.openCommentsExport("a");
    modals.openVersionHistory("a");
    state.source = null;
    captureComments.mockReturnValue(null);
    modals.openCommentsExport("a");
    modals.openVersionHistory("gone");
    expect(modals.anyOpen).toBe(false);
    expect(push.mock.calls.map(([n]) => n.id)).toEqual([
      "comments-export-source-view",
      "version-history-source-view",
      "comments-export-not-ready",
      "version-history-closed:gone",
    ]);
  });

  describe("following a [[link]]", () => {
    afterEach(() => vi.unstubAllGlobals());
    const note = (shown: string) => ({ filePath: `/v/${shown}`, shown, opens: true });
    /** The lookup answers with `notes`, when `gate` lets it; every open succeeds. */
    function serve(notes: string[], gate: Promise<void> = Promise.resolve()) {
      const opened: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          const body = JSON.parse(String(init.body));
          if (!url.endsWith("/find-note")) {
            opened.push(body.filePath);
            return new Response(JSON.stringify({ data: {} }), { status: 200 });
          }
          await gate;
          const matches = notes.map(note);
          const data = {
            matches,
            folder: "v",
            topOnly: false,
            cut: false,
            more: false,
            unread: false,
          };
          return new Response(JSON.stringify({ data }), { status: 200 });
        }),
      );
      return opened;
    }

    it("opens the one note, offers several, and says when there is none", async () => {
      const { modals, push } = setup();
      let opened = serve(["Note.md"]);
      await modals.followNote("a", "Note");
      expect(opened).toEqual(["/v/Note.md"]);
      opened = serve(["Note.md", "b/Note.md"]);
      await modals.followNote("a", "Note");
      expect(opened).toEqual([]);
      expect(modals.noteChoice?.found.matches).toHaveLength(2);
      modals.chooseNote(note("b/Note.md"));
      expect(modals.anyOpen).toBe(false);
      await vi.waitFor(() => expect(opened).toEqual(["/v/b/Note.md"]));
      serve([]);
      await modals.followNote("a", "Gone");
      expect(push.mock.calls.at(-1)?.[0].message).toContain("no note called “Gone”");
    });

    it("looks up a double-clicked link once, and lets another link take over", async () => {
      const { modals, push } = setup();
      let answer = () => {};
      const opened = serve(["Note.md"], new Promise((r) => (answer = r)));
      const lookups = () =>
        vi
          .mocked(fetch)
          .mock.calls.filter(([url]) => String(url).endsWith("/find-note"))
          .map(([, init]) => JSON.parse(String(init?.body)).target);
      const follow = [modals.followNote("a", "One"), modals.followNote("a", "One")];
      await vi.waitFor(() => expect(lookups()).toEqual(["One"]));
      follow.push(modals.followNote("a", "Two"), modals.followNote("a", "Two"));
      answer();
      await Promise.all(follow);
      expect(lookups()).toEqual(["One", "Two"]);
      expect(opened).toEqual(["/v/Note.md"]);
      await modals.followNote("a", "Two");
      expect(lookups()).toEqual(["One", "Two", "Two"]);
      expect(push).not.toHaveBeenCalled();
    });

    it("drops an answer that comes after the user went elsewhere", async () => {
      const { state, modals, push } = setup();
      for (const leave of [
        () => {
          state.active = "b";
        },
        () => {
          state.active = "a";
          state.blocked = true;
        },
      ]) {
        let answer = () => {};
        const opened = serve(["Note.md"], new Promise((r) => (answer = r)));
        const following = modals.followNote("a", "Note");
        leave();
        answer();
        await following;
        expect(opened).toEqual([]);
      }
      expect(modals.anyOpen).toBe(false);
      expect(push).not.toHaveBeenCalled();
    });
  });
});
