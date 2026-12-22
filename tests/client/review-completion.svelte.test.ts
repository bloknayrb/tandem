// @vitest-environment happy-dom
/**
 * `createReviewCompletion` decides when the "review finished" summary shows.
 * No test imported it (#2631).
 */
import { flushSync } from "svelte";
import { afterEach, expect, it } from "vitest";
import {
  createReviewCompletion,
  type ReviewCompletionState,
} from "../../src/client/hooks/useReviewCompletion.svelte.js";
import type { Annotation } from "../../src/shared/types.js";
import { reactiveCell } from "../helpers/reactive-cell.svelte.js";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
});

type Status = Annotation["status"];

function comment(id: string, status: Status): Annotation {
  return {
    id,
    author: "claude",
    type: "comment",
    range: { from: 0, to: 1 },
    content: "c",
    status,
    timestamp: 1,
  } as Annotation;
}

function note(id: string, status: Status): Annotation {
  return { ...comment(id, status), author: "user", type: "note" } as Annotation;
}

function mount(initial: Annotation[]) {
  const cell = reactiveCell(initial);
  let state!: ReviewCompletionState;
  dispose = $effect.root(() => {
    state = createReviewCompletion(() => cell.value);
  });
  flushSync();
  const set = (next: Annotation[]) => {
    cell.value = next;
    flushSync();
  };
  return { state, set };
}

it("shows the summary when the last pending annotation is decided, with the counts", () => {
  const { state, set } = mount([comment("a", "pending"), comment("b", "pending")]);
  expect(state.pendingCount).toBe(2);

  set([comment("a", "accepted"), comment("b", "pending")]);
  expect(state.pendingCount).toBe(1);
  expect(state.showReviewSummary).toBe(false);

  set([comment("a", "accepted"), comment("b", "dismissed")]);
  expect(state.showReviewSummary).toBe(true);
  expect(state.reviewSummaryData).toEqual({ accepted: 1, dismissed: 1, total: 2 });
});

it("stays quiet for a document whose review was already finished when it opened", () => {
  const { state } = mount([comment("a", "accepted")]);
  expect(state.showReviewSummary).toBe(false);
});

it("stays quiet when the pending annotations are removed rather than decided", () => {
  const { state, set } = mount([comment("a", "pending")]);
  set([]);
  expect(state.pendingCount).toBe(0);
  expect(state.showReviewSummary).toBe(false);
});

it("does not count a private note as something left to review", () => {
  const { state, set } = mount([comment("a", "pending"), note("n", "pending")]);
  expect(state.pendingCount).toBe(1);
  set([comment("a", "accepted"), note("n", "pending")]);
  expect(state.reviewSummaryData).toEqual({ accepted: 1, dismissed: 0, total: 1 });
});

it("shows again after it was dismissed once a second round is finished", () => {
  const { state, set } = mount([comment("a", "pending")]);
  set([comment("a", "accepted")]);
  state.dismissReviewSummary();
  flushSync();
  expect(state.showReviewSummary).toBe(false);

  set([comment("a", "accepted"), comment("b", "pending")]);
  expect(state.showReviewSummary).toBe(false);
  set([comment("a", "accepted"), comment("b", "accepted")]);
  expect(state.showReviewSummary).toBe(true);
  expect(state.reviewSummaryData?.total).toBe(2);
});
