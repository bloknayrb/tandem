// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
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
    });
  });
  cleanUp = () => {
    stop();
    editor.destroy();
  };
  flushSync();
  await new Promise((resolve) => requestAnimationFrame(resolve));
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
