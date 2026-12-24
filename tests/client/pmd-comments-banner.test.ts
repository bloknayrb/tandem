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
import { getActionsMap } from "../../src/client/actions/registry.svelte.js";
import PmdCommentsBanner from "../../src/client/components/PmdCommentsBanner.svelte";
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

async function show(state?: PmdCommentsState) {
  const ydoc = new Y.Doc();
  if (state) set(ydoc, state);
  const { container, unmount } = render(PmdCommentsBanner, {
    props: { ydoc, documentId: "d1", fileName: "report.pmd" },
  });
  await tick();
  return { ydoc, container, unmount, banner: () => container.querySelector(BANNER) };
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
    const { container, banner } = await show({ answer: null, waiting: 1 });
    const input = container.querySelector("[data-testid='pmd-comments-name']") as HTMLInputElement;
    expect(input.value).toBe("Bryan");
    await fireEvent.click(button(container, "in"));
    await settle();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(API_PMD_COMMENTS);
    expect(JSON.parse(init.body as string)).toEqual({
      documentId: "d1",
      answer: "in",
      name: "Bryan",
    });
    expect(banner()).toBeNull();

    localStorage.setItem(USER_NAME_KEY, "You");
    const other = await show({ answer: null, waiting: 1 });
    expect((other.container.querySelector("input") as HTMLInputElement).value).toBe("");
  });

  it("stays and says so when the save or the request failed", async () => {
    serve({ data: { answer: "in", save: { status: "error", reason: "No room." } } });
    const { container, banner } = await show({ answer: null, waiting: 1 });
    await fireEvent.click(button(container, "in"));
    await settle();
    expect(banner()?.textContent).toContain("Save failed: No room.");
    serve({ message: "Only from Tandem's own window." }, 403);
    await fireEvent.click(button(container, "out"));
    await settle();
    expect(banner()?.textContent).toContain("Only from Tandem's own window.");
  });

  it("Not now hides it until a save asks again; the palette opens it for a .pmd only", async () => {
    const plain = await show();
    expect(getActionsMap().has("pmd-comments")).toBe(false);
    plain.unmount();

    const { ydoc, container, banner, unmount } = await show({ answer: null, waiting: 1 });
    await fireEvent.click(button(container, "later"));
    await tick();
    expect(banner()).toBeNull();
    set(ydoc, { answer: null, waiting: 2 });
    await tick();
    expect(banner()).toBeTruthy();

    set(ydoc, { answer: "in", waiting: 0 });
    await tick();
    expect(banner()).toBeNull();
    void getActionsMap().get("pmd-comments")?.run();
    await tick();
    expect(banner()?.textContent).toContain("go into report.pmd when you save it");
    // Switching tabs: the next one's entry outlives this banner.
    const next = await show({ answer: null, waiting: 0 });
    unmount();
    expect(getActionsMap().has("pmd-comments")).toBe(true);
    next.unmount();
    expect(getActionsMap().has("pmd-comments")).toBe(false);
  });
});
