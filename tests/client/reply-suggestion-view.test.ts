// @vitest-environment happy-dom

/**
 * #2062: a reply's proposed replacement switches between its text and its
 * changes against the original.
 */

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CommentThread from "../../src/client/panels/CommentThread.svelte";
import {
  REPLY_SUGGESTION_VIEW_KEY,
  replySuggestionView,
} from "../../src/client/panels/reply-suggestion-view.svelte";
import type { Annotation, AnnotationReply } from "../../src/shared/types";
import { makeAnnotation } from "../helpers/ydoc-factory.js";

const ORIGINAL = "The quick brown fox";
const PROPOSED = "The quick red fox";

const reply = (id: string, over: Record<string, unknown> = {}): AnnotationReply =>
  ({
    id,
    annotationId: "a1",
    author: "claude",
    text: "How about this?",
    timestamp: 1,
    suggestedText: PROPOSED,
    ...over,
  }) as AnnotationReply;

function mount(
  replies: AnnotationReply[],
  over: Partial<Annotation> = {},
  onAcceptReplySuggestion = vi.fn(),
) {
  const annotation = {
    ...makeAnnotation({ id: "a1", content: "", timestamp: 1 }),
    audience: "outbound",
    textSnapshot: ORIGINAL,
    ...over,
  } as Annotation;
  const { container } = render(CommentThread, {
    props: { replies, annotation, isPending: true, onAcceptReplySuggestion },
  });
  const get = (testid: string) => container.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  return { container, get, onAcceptReplySuggestion };
}

beforeEach(() => {
  localStorage.clear();
  replySuggestionView.diff = false;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("reply suggestion view", () => {
  it("shows the proposed text, then its changes, then the text again", async () => {
    const { get } = mount([reply("r1")]);
    const box = () => get("reply-suggestion-r1");
    const button = get("reply-suggestion-view-r1") as HTMLElement;
    expect(box()?.textContent).toBe(PROPOSED);
    expect(box()?.querySelector("del, ins")).toBeNull();

    await fireEvent.click(button);
    expect(box()?.querySelector("del")?.textContent).toBe("brown");
    expect(box()?.querySelector("ins")?.textContent).toBe("red");
    expect(box()?.textContent).toBe("The quick brownred fox");
    // The same button, so keyboard focus stays on it.
    expect(get("reply-suggestion-view-r1")).toBe(button);
    expect(button.textContent?.trim()).toBe("Show proposed text");

    await fireEvent.click(button);
    expect(box()?.textContent).toBe(PROPOSED);
  });

  it("is one choice for every reply, and is remembered", async () => {
    const { get } = mount([reply("r1"), reply("r2")]);
    await fireEvent.click(get("reply-suggestion-view-r1") as HTMLElement);
    expect(get("reply-suggestion-r2")?.querySelector("ins")).not.toBeNull();
    expect(localStorage.getItem(REPLY_SUGGESTION_VIEW_KEY)).toBe("diff");

    vi.resetModules();
    const fresh = await import("../../src/client/panels/reply-suggestion-view.svelte");
    expect(fresh.replySuggestionView.diff).toBe(true);
  });

  it("still switches when storage throws", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage disabled");
    });
    const { get } = mount([reply("r1")]);
    await fireEvent.click(get("reply-suggestion-view-r1") as HTMLElement);
    expect(get("reply-suggestion-r1")?.querySelector("ins")).not.toBeNull();
  });

  it("does not click the card underneath", async () => {
    const { container, get } = mount([reply("r1")]);
    const onCard = vi.fn();
    container.parentElement?.addEventListener("click", onCard);
    await fireEvent.click(get("reply-suggestion-view-r1") as HTMLElement);
    expect(onCard).not.toHaveBeenCalled();
  });

  it("accepts the same replacement from either view", async () => {
    const { get, onAcceptReplySuggestion } = mount([reply("r1")]);
    await fireEvent.click(get("reply-suggestion-view-r1") as HTMLElement);
    await fireEvent.click(get("accept-reply-btn-r1") as HTMLElement);
    expect(onAcceptReplySuggestion).toHaveBeenCalledWith("a1", "r1");
  });

  it.each<[string, Record<string, unknown>, Partial<Annotation>]>([
    ["no original", {}, { textSnapshot: undefined }],
    // A diff against the first 200 characters would call the rest "added".
    ["an original cut off at 200", {}, { textSnapshotTruncated: true }],
    ["text too long to compare", { suggestedText: "word ".repeat(2000) }, {}],
    ["no difference", { suggestedText: ORIGINAL }, {}],
    ["a malformed null proposal", { suggestedText: null }, {}],
    ["a malformed number", { suggestedText: 5 }, {}],
  ])("offers no switch for %s, and keeps showing the text", (_label, replyOver, annOver) => {
    replySuggestionView.diff = true;
    const { get } = mount([reply("r1", replyOver)], annOver);
    expect(get("reply-suggestion-r1")).not.toBeNull();
    expect(get("reply-suggestion-r1")?.querySelector("del, ins")).toBeNull();
    expect(get("reply-suggestion-view-r1")).toBeNull();
  });

  it("shows neither box nor switch in a private note's thread", () => {
    const { get } = mount([reply("r1")], {
      type: "note",
      audience: "private",
    } as Partial<Annotation>);
    expect(get("reply-suggestion-r1")).toBeNull();
    expect(get("reply-suggestion-view-r1")).toBeNull();
  });
});
