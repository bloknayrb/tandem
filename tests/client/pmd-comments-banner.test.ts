// @vitest-environment happy-dom

/**
 * PmdCommentsBanner: it asks only when a save left comments out, sends the
 * answer with the name, says when that save didn't land, and comes back from
 * the command palette, where only a `.pmd` lists it.
 */

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import * as pmdActions from "../../src/client/actions/pmd-actions.js";
import { getActionsMap } from "../../src/client/actions/registry.svelte.js";
import PmdCommentsBanner from "../../src/client/components/PmdCommentsBanner.svelte";
import { persistUserName } from "../../src/client/hooks/useUserName.js";
import { API_PMD_COMMENTS } from "../../src/shared/api-paths.js";
import {
  USER_NAME_KEY,
  Y_MAP_DOCUMENT_META,
  Y_MAP_PMD_COMMENTS,
} from "../../src/shared/constants.js";
import type { PmdCommentsState } from "../../src/shared/pmd/comments-state.js";

const BANNER = "[data-testid='pmd-comments-banner']";
const button = (c: Element, which: string) =>
  c.querySelector(`[data-testid='pmd-comments-${which}-btn']`) as HTMLButtonElement;

const set = (ydoc: Y.Doc, state: PmdCommentsState) =>
  void ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_PMD_COMMENTS, state);

let docs = 0;
/** Each its own document, unless named: the window remembers which it asked about. */
async function show(state?: PmdCommentsState, documentId = `d${++docs}`) {
  const ydoc = new Y.Doc();
  if (state) set(ydoc, state);
  const { container, unmount } = render(PmdCommentsBanner, {
    props: { ydoc, documentId, fileName: "report.pmd" },
  });
  await tick();
  return { ydoc, documentId, container, unmount, banner: () => container.querySelector(BANNER) };
}
function serve(data: unknown, status = 200) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(data), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  await tick();
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("PmdCommentsBanner", () => {
  it("asks only when a save left some out, and hides when the server has an answer", async () => {
    expect((await show()).banner()).toBeNull();
    const { ydoc, banner } = await show({ answer: null, waiting: 0 });
    expect(banner()).toBeNull();
    set(ydoc, { answer: null, waiting: 2 });
    await tick();
    expect(banner()?.textContent).toContain("aren't in report.pmd.");
    expect(banner()?.textContent).toContain("Anyone who has the file can read");
    set(ydoc, { answer: "in", waiting: 0 });
    await tick();
    expect(banner()).toBeNull();
  });

  it("sends the answer with the name in Settings, unless that is the default", async () => {
    localStorage.setItem(USER_NAME_KEY, "Bryan");
    const fetch = serve({ data: { answer: "in", save: { status: "saved" } } });
    const { documentId, container, banner } = await show({ answer: null, waiting: 1 });
    const input = container.querySelector("[data-testid='pmd-comments-name']") as HTMLInputElement;
    expect(input.value).toBe("Bryan");
    await fireEvent.click(button(container, "in"));
    await settle();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(API_PMD_COMMENTS);
    expect(JSON.parse(init.body as string)).toEqual({
      documentId,
      answer: "in",
      name: "Bryan",
    });
    expect(banner()).toBeNull();

    localStorage.setItem(USER_NAME_KEY, "You");
    const other = await show({ answer: null, waiting: 1 });
    expect((other.container.querySelector("input") as HTMLInputElement).value).toBe("");
  });

  it("stays and says so when the save or the request failed", async () => {
    const report = vi.spyOn(pmdActions, "reportSaveError").mockImplementation(() => {});
    const failed = {
      status: "error",
      reason: "No room.",
      noticeId: "n1",
      spot: { from: 1, to: 3 },
    };
    serve({ data: { answer: "in", save: failed } });
    const { container, banner, documentId } = await show({ answer: null, waiting: 1 });
    await fireEvent.click(button(container, "in"));
    await settle();
    // One notice, under the server's id, and the scroll: the toolbar save's own path.
    expect(report).toHaveBeenCalledWith(documentId, failed);
    expect(banner()?.textContent).toContain("the save failed: see the notice");
    report.mockRestore();
    serve({ message: "Only from Tandem's own window." }, 403);
    await fireEvent.click(button(container, "out"));
    await settle();
    expect(banner()?.textContent).toContain("Only from Tandem's own window.");
  });

  it("says so for a file that can't be written, and Not now clears it", async () => {
    serve({ data: { answer: "in", save: { status: "skipped", skipCode: "NO_CHANGES" } } });
    const { ydoc, container, banner } = await show({ answer: null, waiting: 1 });
    await fireEvent.click(button(container, "in"));
    set(ydoc, { answer: "in", waiting: 0, name: "Bryan" });
    await settle();
    expect(banner()?.textContent).toContain("Your answer is kept, but report.pmd was not changed");
    await fireEvent.click(button(container, "later"));
    await tick();
    expect(banner()).toBeNull();
  });

  it("passes on what the save had to say", async () => {
    const notify = vi.spyOn(pmdActions, "notifyPmdSave");
    const save = { status: "saved", pmdNotices: ["1 comment couldn't be written."] };
    serve({ data: { answer: "in", save } });
    const { container } = await show({ answer: null, waiting: 1 });
    await fireEvent.click(button(container, "in"));
    await settle();
    expect(notify).toHaveBeenCalledWith({ data: save });
  });

  it("after Not now this window asks no more, on another tab and back too", async () => {
    const first = await show({ answer: null, waiting: 1 });
    await fireEvent.click(button(first.container, "later"));
    set(first.ydoc, { answer: null, waiting: 2 });
    await tick();
    expect(first.banner()).toBeNull();
    first.unmount();
    expect((await show({ answer: null, waiting: 2 }, first.documentId)).banner()).toBeNull();
    expect((await show({ answer: null, waiting: 2 })).banner()).toBeTruthy();
  });

  it("the palette opens it for a .pmd only, with the name used last", async () => {
    const plain = await show();
    expect(getActionsMap().has("pmd-comments")).toBe(false);
    plain.unmount();

    localStorage.setItem(USER_NAME_KEY, "Bryan");
    const { container, banner, unmount } = await show({ answer: "in", waiting: 0, name: "B. B." });
    expect(banner()).toBeNull();
    void getActionsMap().get("pmd-comments")?.run();
    await settle();
    expect(banner()?.textContent).toContain("go into report.pmd when you save it");
    const input = container.querySelector("input") as HTMLInputElement;
    expect(input.value).toBe("B. B.");
    // Switching tabs: the next one's entry outlives this banner.
    const next = await show({ answer: null, waiting: 0 });
    unmount();
    expect(getActionsMap().has("pmd-comments")).toBe(true);
    next.unmount();
    expect(getActionsMap().has("pmd-comments")).toBe(false);
  });

  it("follows the name in Settings until one is typed", async () => {
    const { container } = await show({ answer: null, waiting: 1 });
    const input = container.querySelector("input") as HTMLInputElement;
    persistUserName("Bryan");
    await tick();
    expect(input.value).toBe("Bryan");
    await fireEvent.input(input, { target: { value: "BB" } });
    persistUserName("Someone");
    await tick();
    expect(input.value).toBe("BB");
  });
});
