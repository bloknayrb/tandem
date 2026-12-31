// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { AnnotationExtension } from "../../src/client/editor/extensions/annotation";
import { createMarginPositions } from "../../src/client/hooks/useMarginPositions.svelte";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants";
import type { Annotation } from "../../src/shared/types";

const TEXT = "alpha bravo charlie";

let cleanUp: (() => void) | undefined;
afterEach(() => cleanUp?.());

async function mount(ydoc: Y.Doc, comments: Annotation[]) {
  for (const c of comments) ydoc.getMap(Y_MAP_ANNOTATIONS).set(c.id, c);
  const editor = new Editor({
    extensions: [
      ...buildSchemaExtensions(),
      Collaboration.configure({ document: ydoc }),
      AnnotationExtension.configure({ ydoc }),
    ],
  });
  let margin!: ReturnType<typeof createMarginPositions>;
  const stop = $effect.root(() => {
    margin = createMarginPositions({
      getEditor: () => editor,
      getYdoc: () => ydoc,
      getAnnotations: () => comments,
      getLayerEl: () => editor.view.dom.parentElement,
      getEnabled: () => true,
      getTextVisibility: () => null,
      getReachIds: () => null,
      getRowEndIds: () => new Set(),
    });
  });
  cleanUp = () => {
    stop();
    editor.destroy();
  };
  flushSync();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  return { margin, editor };
}

/** For each marked piece of the text, the comment that pointing at it means. */
async function pieces(ranges: Record<string, string>): Promise<[string, string | null][]> {
  const ydoc = new Y.Doc();
  loadMarkdown(ydoc, `${TEXT}\n`);
  const comments = Object.entries(ranges).map(([id, words]) => {
    const from = TEXT.indexOf(words);
    const range = { from, to: from + words.length };
    const base = { id, author: "user", type: "comment", content: "x", timestamp: 0 };
    return { ...base, status: "pending", range } as unknown as Annotation;
  });
  const { margin, editor } = await mount(ydoc, comments);
  expect(margin.idAt(document.createElement("span"))).toBeNull();
  return [...editor.view.dom.querySelectorAll("[data-annotation-id]")].map((mark) => [
    mark.textContent ?? "",
    margin.idAt(mark),
  ]);
}

describe("the comment that a mark in the text belongs to", () => {
  it("is the mark's own where two comments touch", async () => {
    expect(await pieces({ a: "alpha ", b: "bravo " })).toEqual([
      ["alpha ", "a"],
      ["bravo ", "b"],
    ]);
  });

  it("is the shortest where they overlap, whichever was added first", async () => {
    const expected = [
      ["alpha ", "long"],
      ["bravo", "short"],
      [" charlie", "long"],
    ];
    expect(await pieces({ long: TEXT, short: "bravo" })).toEqual(expected);
    cleanUp?.();
    expect(await pieces({ short: "bravo", long: TEXT })).toEqual(expected);
  });
});

describe("a comment whose words are not where it stands", () => {
  it("keeps its card's place, and gets no line and no mark", async () => {
    const ydoc = new Y.Doc();
    loadMarkdown(ydoc, `${TEXT}\n`);
    const at = (id: string, from: number, to: number, textSnapshot: unknown) =>
      ({
        ...{ id, author: "user", type: "comment", content: "x", timestamp: 0 },
        ...{ status: "pending", range: { from, to }, textSnapshot },
      }) as unknown as Annotation;
    const comments = [
      at("right", 0, 5, "alpha"),
      at("other-words", 6, 11, "delta"),
      at("point", 12, 12, "gone"),
      at("not-text", 6, 11, 42),
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { margin, editor } = await mount(ydoc, comments);
    // happy-dom draws nothing: every place is the same one.
    editor.view.coordsAtPos = () => ({ top: 10, bottom: 30, left: 5, right: 5 });
    editor.view.dispatch(editor.state.tr);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect([...margin.byId.keys()]).toEqual(["right", "other-words", "point", "not-text"]);
    expect([...margin.rowYById.keys()]).toEqual(["right"]);
    const marked = [...editor.view.dom.querySelectorAll("[data-annotation-id]")];
    expect(marked.map((mark) => mark.getAttribute("data-annotation-id"))).toEqual(["right"]);
    // It would, once for each key typed.
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
