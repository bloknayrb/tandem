// @vitest-environment happy-dom

/**
 * CompareModal (ADR-057 PR 4): the conflict banner's compare of the file on
 * disk with the document now.
 */

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import CompareModal from "../../src/client/components/CompareModal.svelte";
import ExternalConflictBanner from "../../src/client/components/ExternalConflictBanner.svelte";
import type { OpenTab } from "../../src/client/types";
import { COMPARE_TIMEOUT_MS, compareDocument } from "../../src/client/utils/backups";
import { API_EXTERNAL_CONFLICT_RESOLVE } from "../../src/shared/api-paths";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../src/shared/constants";
import { withInternal } from "../../src/shared/origins";
import type { ExternalConflictState } from "../../src/shared/types";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function settle() {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await tick();
  }
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CompareModal", () => {
  it("Refresh reads the file on disk again", async () => {
    let n = 0;
    const fetchMock = vi.fn(() => {
      n++;
      return Promise.resolve(
        json({
          data: { current: "now\n", other: `disk ${n}\n`, otherLabel: "disk", truncated: false },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(CompareModal, {
      props: { documentId: "doc-1", fileName: "a.md", onClose: vi.fn() },
    });
    await settle();
    expect(container.querySelector("[data-testid='diff-view']")?.textContent).toContain("disk 1");
    await fireEvent.click(
      container.querySelector("[data-testid='compare-refresh']") as HTMLElement,
    );
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-testid='diff-view']")?.textContent).toContain("disk 2");
  });

  it("a drag that ends on the backdrop does not close it; a click on the backdrop does", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          json({ data: { current: "a\n", other: "b\n", otherLabel: "disk", truncated: false } }),
        ),
      ),
    );
    const onClose = vi.fn();
    const { container } = render(CompareModal, {
      props: { documentId: "doc-1", fileName: "a.md", onClose },
    });
    await settle();
    const backdrop = container.querySelector(".modal-backdrop") as HTMLElement;
    const dialog = container.querySelector("[data-testid='compare-modal']") as HTMLElement;
    await fireEvent.pointerDown(dialog);
    await fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    await fireEvent.pointerDown(backdrop);
    await fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalled();
  });

  it("never shows the previous comparison when it opens again", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        calls++;
        // The second open's fetch never answers, so only a stale result could show.
        if (calls > 1) return new Promise<Response>(() => {});
        return Promise.resolve(
          json({ data: { current: "a\n", other: "OLD\n", otherLabel: "disk", truncated: false } }),
        );
      }),
    );
    const { container, rerender } = render(CompareModal, {
      props: { documentId: "doc-a", fileName: "a.md", onClose: vi.fn() },
    });
    await settle();
    expect(container.querySelector("[data-testid='diff-view']")?.textContent).toContain("OLD");
    await rerender({ documentId: null, fileName: "", onClose: vi.fn() });
    await settle();
    await rerender({ documentId: "doc-b", fileName: "b.md", onClose: vi.fn() });
    await settle();
    expect(container.querySelector("[data-testid='diff-view']")).toBeNull();
    expect(container.textContent).toContain("Comparing");
  });
});

describe("CompareModal: choosing here", () => {
  const q = (c: HTMLElement, id: string) =>
    c.querySelector(`[data-testid='${id}']`) as HTMLElement | null;
  const raise = (ydoc: Y.Doc, detectedAt: number | null) =>
    withInternal(ydoc, () => {
      const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
      if (detectedAt === null) meta.delete(Y_MAP_EXTERNAL_CONFLICT);
      else {
        const state: ExternalConflictState = {
          kind: "external-edit",
          diskChanged: true,
          detectedAt,
        };
        meta.set(Y_MAP_EXTERNAL_CONFLICT, state);
      }
    });

  /** The window open over a pending question; `onResolve` answers the choice's request. */
  async function open(
    onResolve: (
      body: Record<string, unknown>,
      init?: RequestInit,
    ) => Response | Promise<Response> = () => json({ success: true }),
    onCompare: () => Response | Promise<Response> = () =>
      json({ data: { current: "a\n", other: "b\n", otherLabel: "disk", truncated: false } }),
  ) {
    const ydoc = new Y.Doc();
    raise(ydoc, 1);
    const tab = {
      id: "doc-1",
      fileName: "a.md",
      format: "md",
      source: "file",
      readOnly: false,
      ydoc,
    } as unknown as OpenTab;
    const sent: Record<string, unknown>[] = [];
    const compared = vi.fn(onCompare);
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (!url.endsWith(API_EXTERNAL_CONFLICT_RESOLVE)) return Promise.resolve(compared());
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sent.push(body);
        return Promise.resolve(onResolve(body, init));
      }),
    );
    const onClose = vi.fn();
    const props = {
      documentId: "doc-1",
      fileName: "a.md",
      tab,
      activeDocumentId: "doc-1",
      onClose,
    };
    const view = render(CompareModal, { props });
    await settle();
    return { ...view, ydoc, tab, sent, onClose, props, compared };
  }

  it("Keep sends the question the comparison was made for, and closes once it is gone", async () => {
    const t = await open();
    expect(q(t.container, "compare-choice-message")?.textContent).toContain(
      "reloading keeps your unsaved edits in Version history",
    );
    await fireEvent.click(q(t.container, "compare-keep") as HTMLElement);
    await settle();
    expect(t.sent).toEqual([{ documentId: "doc-1", choice: "keep", detectedAt: 1 }]);
    // A success that changed nothing (a stale or skipped request) must not close it.
    expect(t.onClose).not.toHaveBeenCalled();
    raise(t.ydoc, null);
    await settle();
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it("a file that changed again blocks both choices until Refresh, and never swaps the text", async () => {
    const t = await open();
    raise(t.ydoc, 2);
    await settle();
    expect(t.compared).toHaveBeenCalledTimes(1);
    expect(q(t.container, "compare-choice-message")?.textContent).toContain("Refresh to see it");
    expect(q(t.container, "compare-keep")?.getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(q(t.container, "compare-keep") as HTMLElement);
    await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
    await settle();
    expect(t.sent).toEqual([]);
    await fireEvent.click(q(t.container, "compare-refresh") as HTMLElement);
    await settle();
    await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
    await settle();
    expect(t.sent).toEqual([{ documentId: "doc-1", choice: "reload", detectedAt: 2 }]);
  });

  it("a change while the comparison is still loading makes it stale", async () => {
    let answer: (r: Response) => void = () => {};
    const t = await open(undefined, () => new Promise<Response>((r) => (answer = r)));
    expect(q(t.container, "compare-keep")?.getAttribute("aria-disabled")).toBe("true");
    raise(t.ydoc, 2);
    answer(json({ data: { current: "a\n", other: "b\n", otherLabel: "disk", truncated: false } }));
    await settle();
    expect(q(t.container, "compare-keep")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("a refused backup offers Reload anyway, in the window", async () => {
    const t = await open(
      (body) =>
        new Response(
          JSON.stringify(
            body.discardUnsavedEdits
              ? { success: true }
              : { error: "BACKUP_FAILED", message: "Couldn't keep a backup." },
          ),
          { status: body.discardUnsavedEdits ? 200 : 409 },
        ),
    );
    await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
    await settle();
    expect(t.container.textContent).toContain("Couldn't keep a backup.");
    await fireEvent.click(q(t.container, "compare-reload-anyway") as HTMLElement);
    await settle();
    expect(t.sent[1]).toEqual({
      documentId: "doc-1",
      choice: "reload",
      detectedAt: 1,
      discardUnsavedEdits: true,
    });
  });

  it("a tab object replaced for a metadata change keeps the request under way", async () => {
    let answer: (r: Response) => void = () => {};
    const t = await open(() => new Promise<Response>((r) => (answer = r)));
    await fireEvent.click(q(t.container, "compare-keep") as HTMLElement);
    await settle();
    await t.rerender({ ...t.props, tab: { ...t.tab, readOnly: false } });
    await settle();
    expect(q(t.container, "compare-keep")?.textContent).toContain("Keeping");
    expect(t.onClose).not.toHaveBeenCalled();
    answer(json({ success: true }));
    await settle();
  });

  it("a comparison that failed allows no choice", async () => {
    const t = await open(undefined, () => new Response("{}", { status: 500 }));
    await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
    await settle();
    expect(t.sent).toEqual([]);
    expect(q(t.container, "compare-choice-message")?.textContent).toContain("from the banner");
  });

  it.each([413, 422])(
    "a file that can't be compared (%i) doesn't send the user round Refresh",
    async (status) => {
      const t = await open(
        undefined,
        () => new Response(JSON.stringify({ message: "Not readable." }), { status }),
      );
      expect(q(t.container, "compare-error")?.textContent).toBe("Not readable.");
      expect(q(t.container, "compare-choice-message")?.textContent).toMatch(
        /^Close this window and choose from the banner/,
      );
    },
  );

  it("a window that may not compare isn't sent to Refresh at all", async () => {
    const t = await open(undefined, () => new Response("{}", { status: 403 }));
    expect(q(t.container, "compare-choice-message")?.textContent).toBe(
      "Close this window and choose from the banner.",
    );
  });

  it("while loading it says when choosing starts, and Refresh works once the file moved on", async () => {
    const t = await open(undefined, () => new Promise<Response>(() => {}));
    expect(q(t.container, "compare-choice-message")?.textContent).toContain(
      "once the comparison is shown",
    );
    await fireEvent.click(q(t.container, "compare-refresh") as HTMLElement);
    expect(t.compared).toHaveBeenCalledTimes(1);
    raise(t.ydoc, 2);
    await settle();
    await fireEvent.click(q(t.container, "compare-refresh") as HTMLElement);
    await settle();
    expect(t.compared).toHaveBeenCalledTimes(2);
  });

  it("stops the request when the window closes", async () => {
    const t = await open(undefined, () => new Promise<Response>(() => {}));
    const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await t.rerender({ ...t.props, documentId: null as unknown as string });
    expect(signal?.aborted).toBe(true);
  });

  it("says it took too long when the limit passes with the answer half here", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            new Promise((_, reject) =>
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
            ),
        }),
      ),
    );
    try {
      const answer = compareDocument("doc-1", "disk");
      await vi.advanceTimersByTimeAsync(COMPARE_TIMEOUT_MS);
      expect(await answer).toMatchObject({
        ok: false,
        message: expect.stringContaining("taking too long"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a comparison that never comes, and offers Refresh", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      ),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let container: HTMLElement;
    try {
      ({ container } = render(CompareModal, {
        props: { documentId: "doc-1", fileName: "a.pmd", onClose: vi.fn() },
      }));
      await tick();
      vi.advanceTimersByTime(COMPARE_TIMEOUT_MS);
    } finally {
      vi.useRealTimers();
    }
    await settle();
    expect(q(container, "compare-error")?.textContent).toContain("taking too long");
    expect(q(container, "compare-refresh")?.getAttribute("aria-disabled")).toBe("false");
  });

  it("a choice under way blocks another after closing and opening again", async () => {
    let answer: (r: Response) => void = () => {};
    const t = await open(() => new Promise<Response>((r) => (answer = r)));
    await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
    await t.rerender({ ...t.props, documentId: null as unknown as string });
    await settle();
    await t.rerender(t.props);
    await settle();
    await fireEvent.click(q(t.container, "compare-keep") as HTMLElement);
    await settle();
    expect(t.sent).toHaveLength(1);
    answer(json({ success: true }));
    await settle();
    await fireEvent.click(q(t.container, "compare-keep") as HTMLElement);
    await settle();
    expect(t.sent).toHaveLength(2);
  });

  it("a choice the server never answers frees the buttons again, and says so", async () => {
    let signal: AbortSignal | undefined;
    const t = await open((_, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) =>
        signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError"))),
      );
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
      expect(q(t.container, "compare-keep")?.getAttribute("aria-disabled")).toBe("true");
      vi.advanceTimersByTime(30_000);
    } finally {
      vi.useRealTimers();
    }
    expect(signal?.aborted).toBe(true);
    await settle();
    expect(q(t.container, "compare-keep")?.getAttribute("aria-disabled")).toBe("false");
    expect(t.container.textContent).toContain("taking too long to answer");
  });

  it("keeps Reload anyway when the server says success but skipped it", async () => {
    let n = 0;
    const t = await open(() =>
      ++n === 1
        ? new Response(JSON.stringify({ error: "BACKUP_FAILED", message: "No room." }), {
            status: 409,
          })
        : json({ success: true }),
    );
    await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
    await settle();
    await fireEvent.click(q(t.container, "compare-reload-anyway") as HTMLElement);
    await settle();
    expect(t.sent).toHaveLength(2);
    expect(t.container.textContent).not.toContain("No room.");
    expect(q(t.container, "compare-reload-anyway")).toBeTruthy();
  });

  it("a document opened again shows no failure from before it was closed", async () => {
    const t = await open(
      () =>
        new Response(JSON.stringify({ error: "BACKUP_FAILED", message: "No room." }), {
          status: 409,
        }),
    );
    await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
    await settle();
    expect(t.container.textContent).toContain("No room.");
    // Reopening makes a new Y.Doc, and the server restores the same question into it.
    const ydoc = new Y.Doc();
    raise(ydoc, 1);
    await t.rerender({ ...t.props, tab: { ...t.tab, ydoc } });
    await settle();
    expect(q(t.container, "compare-keep")).toBeTruthy();
    expect(t.container.textContent).not.toContain("No room.");
    expect(q(t.container, "compare-reload-anyway")).toBeNull();
  });

  it("announces only what the banner has not: why there is no choosing", async () => {
    const t = await open();
    const live = () => q(t.container, "compare-choice-live")?.textContent?.trim();
    expect(live()).toBe("");
    raise(t.ydoc, 2);
    await settle();
    expect(live()).toContain("Refresh to see it");
  });

  it("a refusal that arrives after the window closed shows in the banner, with its way out", async () => {
    let answer: (r: Response) => void = () => {};
    const t = await open(() => new Promise<Response>((r) => (answer = r)));
    const banner = render(ExternalConflictBanner, {
      props: {
        ydoc: t.ydoc,
        documentId: "doc-1",
        fileName: "a.md",
        format: "md",
        source: "file",
        readOnly: false,
      },
    }).container;
    await fireEvent.click(q(t.container, "compare-reload") as HTMLElement);
    await t.rerender({ ...t.props, documentId: null as unknown as string, tab: undefined });
    await settle();
    answer(
      new Response(JSON.stringify({ error: "BACKUP_FAILED", message: "No room." }), {
        status: 409,
      }),
    );
    await settle();
    expect(banner.textContent).toContain("No room.");
    expect(q(banner, "external-conflict-reload-anyway-btn")).toBeTruthy();
    // A newer question starts clean.
    raise(t.ydoc, 2);
    await settle();
    expect(banner.textContent).not.toContain("No room.");
    expect(q(banner, "external-conflict-reload-anyway-btn")).toBeNull();
  });

  it("a question that arrives after the comparison asks for Refresh without saying 'again'", async () => {
    const t = await open();
    const ydoc = new Y.Doc();
    await t.rerender({ ...t.props, tab: { ...t.tab, ydoc } });
    await fireEvent.click(q(t.container, "compare-refresh") as HTMLElement);
    await settle();
    raise(ydoc, 3);
    await settle();
    const message = q(t.container, "compare-choice-message")?.textContent;
    expect(message).toContain("Refresh to see it");
    expect(message).not.toContain("again");
  });

  it("stays open when the document is replaced by one not filled yet", async () => {
    const t = await open();
    await t.rerender({ ...t.props, tab: { ...t.tab, ydoc: new Y.Doc() } });
    await settle();
    expect(t.onClose).not.toHaveBeenCalled();
  });

  it("gives focus to the editor when a choice took the banner's button away, if it shows that document", async () => {
    for (const [active, expected] of [
      ["doc-1", "editor"],
      ["doc-2", "body"],
    ] as const) {
      const button = document.body.appendChild(document.createElement("button"));
      const editor = document.body.appendChild(document.createElement("div"));
      editor.className = "tiptap";
      editor.tabIndex = -1;
      button.focus();
      const t = await open();
      await t.rerender({ ...t.props, activeDocumentId: active });
      button.remove();
      await t.rerender({
        ...t.props,
        activeDocumentId: active,
        documentId: null as unknown as string,
      });
      await settle();
      expect(document.activeElement).toBe(expected === "editor" ? editor : document.body);
      editor.remove();
      cleanup();
    }
  });

  it("with no question pending it only shows, and stays open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          json({ data: { current: "a\n", other: "b\n", otherLabel: "disk", truncated: false } }),
        ),
      ),
    );
    const onClose = vi.fn();
    const { container } = render(CompareModal, {
      props: { documentId: "doc-1", fileName: "a.md", onClose },
    });
    await settle();
    expect(q(container, "compare-keep")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("is two columns in a wide window and one in a narrow one", async () => {
    const wide = window.innerWidth;
    try {
      Object.assign(window, { innerWidth: 1200 });
      const t = await open();
      expect(q(t.container, "diff-table")).toBeTruthy();
      cleanup();
      Object.assign(window, { innerWidth: 700 });
      const n = await open();
      expect(q(n.container, "diff-table")).toBeNull();
      expect(q(n.container, "diff-line")).toBeTruthy();
    } finally {
      Object.assign(window, { innerWidth: wide });
    }
  });
});
