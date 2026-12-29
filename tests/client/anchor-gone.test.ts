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
  it.each<[string, Extras, boolean]>([
    ["a reload took its text away", DETACHED, true],
    ["attached", ANCHOR, false],
    ["the user's own edit under it, its anchor lost", { textSnapshot: "howdy" }, false],
    ["no snapshot", { textSnapshot: undefined, ...DETACHED }, false],
    ["blank snapshot", { textSnapshot: " \n", ...DETACHED }, false],
    ["resolved", { status: "accepted", ...DETACHED }, false],
    ["no range", { range: undefined }, false],
  ])("%s → %s", (_label, extras, gone) => {
    expect(isTextGone(comment(extras))).toBe(gone);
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

  it("a click goes to the text, and nowhere once a reload took it away", () => {
    const { api, unmount } = mount([]);
    api.scrollToAnnotation(comment());
    expect(reveal).toHaveBeenCalledTimes(1);

    api.scrollToAnnotation(comment({ ...DETACHED, textSnapshot: "howdy" }));
    expect(reveal).toHaveBeenCalledTimes(1);

    // A browser comment has no snapshot: nothing says the place is wrong.
    api.scrollToAnnotation(comment({ textSnapshot: undefined }));
    // The user edited the text of one that lost its anchor.
    api.scrollToAnnotation(comment({ textSnapshot: "howdy" }));
    // Accepting put this text there, or took it away.
    const accepted = { status: "accepted", textSnapshot: "howdy" };
    api.scrollToAnnotation(comment({ ...accepted, suggestedText: "hello" }));
    api.scrollToAnnotation(comment({ ...accepted, ...DETACHED, suggestedText: "" }));
    expect(reveal).toHaveBeenCalledTimes(5);

    // Accepted, then taken away by a reload.
    api.scrollToAnnotation(comment({ ...accepted, ...DETACHED, suggestedText: "hey" }));
    expect(reveal).toHaveBeenCalledTimes(5);
    unmount();
  });

  it("a click follows text that only moved, to the nearest copy", () => {
    editor.commands.setContent("<p>world, oh world</p><h2>and world</h2><p>otherworldly</p>");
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
    // Not the inside of another word.
    api.scrollToAnnotation(comment({ textSnapshot: "world", range: range(35, 40) }));
    expect(shown()).toEqual([22, "world"]);
    // A cut-off snapshot is only the beginning of it.
    const cut = { textSnapshot: "wor", textSnapshotTruncated: true };
    api.scrollToAnnotation(comment({ ...cut, range: range(8, 13) }));
    expect(shown()).toEqual([11, "world"]);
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
  ])("a %s says so, and only then", (_kind, extras, text) => {
    const ann = comment({ ...DETACHED, ...extras });
    expect(goneText(ann)).toContain(text);
    const quiet = card(comment({ ...extras, range: range(0, 5) }));
    expect(quiet.view.queryByTestId("anchor-gone-a1")).toBeNull();
    quiet.unmount();
    const { view, unmount } = card(ann);
    expect(view.getByTestId("anchor-gone-a1").textContent).toContain(text);
    unmount();
  });

  it("leaves it to Accept's own reason, where there is an Accept", () => {
    const lost = comment({ ...DETACHED, suggestedText: "howdy" });
    const { view, unmount } = card(lost, { targetLost: true });
    expect(view.queryByTestId("anchor-gone-a1")).toBeNull();
    unmount();
    const without = card(lost, { targetLost: true, onAccept: undefined });
    expect(without.view.getByTestId("anchor-gone-a1")).toBeTruthy();
    without.unmount();
  });
});
