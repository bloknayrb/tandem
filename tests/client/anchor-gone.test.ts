// @vitest-environment happy-dom

/**
 * The card says when the text an annotation was on is no longer in the document
 * (1.5): the verdict, the line on the card, and the click that must not take the
 * user to whatever stands there now.
 *
 * Live Tiptap editor, as in `suggestion-target-lost.test.ts`, and renders are
 * unmounted by hand for the reason given there.
 */

import { render, within } from "@testing-library/svelte";
import { Editor } from "@tiptap/core";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";

const reveal = vi.hoisted(() => vi.fn());
vi.mock("../../src/client/editor/reveal-range", () => ({ revealRange: reveal }));

import AnnotationCard from "../../src/client/panels/AnnotationCard.svelte";
import { goneText, isTextGone } from "../../src/client/panels/anchor-gone";
import type {
  UseAnnotationReviewReturn,
  useAnnotationReview,
} from "../../src/client/panels/useAnnotationReview.svelte";
import UseAnnotationReviewHarness from "../../src/client/svelte-harness/UseAnnotationReviewHarness.svelte";
import { SNAPSHOT_CAP } from "../../src/shared/snapshot";
import type { Annotation } from "../../src/shared/types";
import { range } from "../helpers/positions";

type Extras = Record<string, unknown>;

const comment = (extras: Extras = {}): Annotation =>
  ({
    id: "a1",
    type: "comment",
    author: "claude",
    audience: "outbound",
    status: "pending",
    content: "why",
    timestamp: 0,
    range: range(0, 5),
    textSnapshot: "hello",
    ...extras,
  }) as Annotation;

const DETACHED = { range: range(3, 3) };
const ANCHOR = { relRange: { fromRel: {}, toRel: {} } };

describe("isTextGone", () => {
  const long = "x".repeat(SNAPSHOT_CAP);
  it.each<[string, Extras, string, boolean]>([
    ["its text stands where it was", {}, "hello world", false],
    ["a reload took its text away", DETACHED, "bye world", true],
    ["taken away, and back where it was", DETACHED, "oh hello", false],
    ["taken away, and back further on in its line", DETACHED, "The hello", false],
    ["taken away, though a copy stands before it", { range: range(9, 9) }, "hello so bye", true],
    ["taken away, though a copy stands on another line", DETACHED, "bye\nhello", true],
    // Which of them it was can't be told.
    ["taken away, and one of two copies there", DETACHED, "oh hello hello", true],
    ["a later paragraph made a heading", { textSnapshot: "a\nb" }, "Oh a\n## b", false],
    ["a line break that became a space", { textSnapshot: "a\nb" }, "Oh! a b", false],
    ["its heading's level changed", { textSnapshot: "## a" }, "Oh!\n### a", false],
    ["its heading rewritten, its word elsewhere", { textSnapshot: "## a" }, "## b\nOh a", true],
    ["taken away with all the rest", DETACHED, "", true],
    ["other text there, its own nowhere", {}, "howdy world", true],
    // Not re-attached yet, but the user can still see the text.
    ["other text there, its own further on", {}, "Oh! hello world", false],
    ["anchored: the user's own edit under it", ANCHOR, "howdy world", false],
    ["no snapshot", { textSnapshot: undefined }, "howdy world", false],
    ["blank snapshot", { textSnapshot: " \n", ...DETACHED }, "howdy world", false],
    ["resolved", { status: "accepted", ...DETACHED }, "howdy world", false],
    ["no range", { range: undefined }, "howdy world", false],
    ["an editor still filling up", {}, "", false],
    [
      "a cut-off snapshot whose text still stands",
      { textSnapshot: long, textSnapshotTruncated: true, range: range(0, 5000) },
      "x".repeat(5000),
      false,
    ],
  ])("%s → %s", (_label, extras, flat, gone) => {
    expect(isTextGone(comment(extras), () => flat)).toBe(gone);
  });

  it("does not read the document for an anchored record", () => {
    const flat = vi.fn(() => "hello world");
    isTextGone(comment(ANCHOR), flat);
    expect(flat).not.toHaveBeenCalled();
  });
});

describe("in the editor", () => {
  let ydoc: Y.Doc;
  let editor: Editor;
  beforeEach(() => {
    reveal.mockClear();
    ydoc = new Y.Doc();
    editor = new Editor({ extensions: buildSchemaExtensions(), content: "<p>hello world</p>" });
  });
  afterEach(() => {
    editor.destroy();
    ydoc.destroy();
  });

  function mount(annotations: Annotation[]) {
    let api: UseAnnotationReviewReturn | undefined;
    const r = render(UseAnnotationReviewHarness, {
      props: {
        params: {
          getYdoc: () => ydoc,
          getEditor: () => editor,
          getAnnotations: () => annotations,
          onActiveAnnotationChange: () => {},
          getScrollBehavior: () => "auto",
        },
        onReady: (returned: ReturnType<typeof useAnnotationReview>) => {
          api = returned;
        },
      },
    });
    if (!api) throw new Error("useAnnotationReview did not report ready");
    return { api, unmount: r.unmount };
  }

  it("follows the document as it changes", async () => {
    const { api, unmount } = mount([comment()]);
    expect(api.isTextGone("a1")).toBe(false);
    editor.commands.insertContentAt({ from: 1, to: 6 }, "bye");
    await vi.waitFor(async () => {
      await tick();
      expect(api.isTextGone("a1")).toBe(true);
    });
    unmount();
  });

  it("doesn't wait for ever while the document keeps changing", async () => {
    const { api, unmount } = mount([comment()]);
    editor.commands.insertContentAt({ from: 1, to: 6 }, "bye");
    const writing = setInterval(() => editor.commands.insertContent("x"), 50);
    try {
      await vi.waitFor(() => expect(api.isTextGone("a1")).toBe(true), { timeout: 5000 });
    } finally {
      clearInterval(writing);
    }
    unmount();
  }, 10_000);

  it("a click goes to the text, and nowhere when other text stands there", () => {
    const { api, unmount } = mount([]);
    api.scrollToAnnotation(comment());
    expect(reveal).toHaveBeenCalledTimes(1);

    api.scrollToAnnotation(comment({ textSnapshot: "howdy" }));
    api.scrollToAnnotation(comment({ ...DETACHED, textSnapshot: "howdy" }));
    expect(reveal).toHaveBeenCalledTimes(1);

    // A browser comment has no snapshot: nothing says the place is wrong.
    api.scrollToAnnotation(comment({ textSnapshot: undefined }));
    // Accepting put this text there.
    api.scrollToAnnotation(
      comment({ status: "accepted", textSnapshot: "howdy", suggestedText: "hello" }),
    );
    expect(reveal).toHaveBeenCalledTimes(3);

    // Accepted, then taken away by a reload.
    api.scrollToAnnotation(
      comment({ status: "accepted", textSnapshot: "howdy", suggestedText: "hey", ...DETACHED }),
    );
    expect(reveal).toHaveBeenCalledTimes(3);
    unmount();
  });

  it("a click follows text that only moved, to the nearest copy", () => {
    editor.commands.setContent("<p>world, oh world</p><h2>and world</h2>");
    const { api, unmount } = mount([]);
    const shown = () => {
      const { from, to } = reveal.mock.lastCall?.[1] as { from: number; to: number };
      return [from, editor.state.doc.textBetween(from, to)];
    };
    // Flat text: "world, oh world\n## and world".
    api.scrollToAnnotation(comment({ textSnapshot: "world", range: range(8, 13) }));
    expect(shown()).toEqual([11, "world"]);
    api.scrollToAnnotation(comment({ textSnapshot: "world", range: range(21, 26) }));
    expect(shown()).toEqual([22, "world"]);
    unmount();
  });
});

describe("the card", () => {
  function card(annotation: Annotation, props: Extras = {}) {
    const r = render(AnnotationCard, {
      props: {
        annotation,
        onAccept: () => {},
        onDismiss: () => {},
        aiDisabled: false,
        ...props,
      },
    });
    return { view: within(r.container), unmount: r.unmount };
  }

  it.each<[string, Extras, string]>([
    ["comment", {}, "The text this comment was on has changed or been removed."],
    ["note", { type: "note", author: "user", audience: "private" }, "The text this note was on"],
    ["highlight", { type: "highlight", author: "user" }, "The text this highlight was on"],
    ["suggestion", { suggestedText: "howdy" }, "The text this suggestion was on"],
  ])("a %s says so, and only when told", (_kind, extras, text) => {
    const ann = comment(extras);
    expect(goneText(ann)).toContain(text);
    const quiet = card(ann);
    expect(quiet.view.queryByTestId("anchor-gone-a1")).toBeNull();
    quiet.unmount();
    const { view, unmount } = card(ann, { textGone: true });
    expect(view.getByTestId("anchor-gone-a1").textContent).toContain(text);
    unmount();
  });

  it("leaves it to Accept's own reason when that is shown", () => {
    const { view, unmount } = card(comment({ suggestedText: "howdy" }), {
      textGone: true,
      targetLost: true,
    });
    expect(view.queryByTestId("anchor-gone-a1")).toBeNull();
    unmount();
  });
});
