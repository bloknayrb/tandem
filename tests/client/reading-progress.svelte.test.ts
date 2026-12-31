// @vitest-environment happy-dom

import type { Editor } from "@tiptap/core";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import { createReadingProgress } from "../../src/client/shell/reading-progress.svelte";

/** happy-dom lays nothing out, so each element is given its place. */
function place(el: HTMLElement, box: { top: number; height: number } | null) {
  el.getClientRects = () => (box ? [{}] : []) as unknown as DOMRectList;
  el.getBoundingClientRect = () => {
    const top = (box?.top ?? 0) - (el.closest(".scrolls")?.scrollTop ?? 0);
    return { top, bottom: top + (box?.height ?? 0) } as DOMRect;
  };
}

function scroller(className: string, clientHeight: number, scrollHeight: number) {
  const el = document.body.appendChild(document.createElement("div"));
  el.className = className;
  el.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  Object.defineProperties(el, {
    clientHeight: { value: clientHeight },
    scrollHeight: { value: scrollHeight },
  });
  return el;
}

/** A 500px view of blocks 400px high each; a `null` block is folded away. */
function text(blocks: ("shown" | null)[]) {
  const view = scroller("editor-scroll scrolls", 500, 5000);
  const content = view.appendChild(document.createElement("div"));
  let top = 0;
  for (const block of blocks) {
    place(content.appendChild(document.createElement("p")), block && { top, height: 400 });
    if (block) top += 400;
  }
  return { view, editor: { isDestroyed: false, view: { dom: content } } as unknown as Editor };
}

const scrollTo = (el: HTMLElement, top: number) => {
  el.scrollTop = top;
  el.dispatchEvent(new Event("scroll"));
};

let stop = () => {};
function track(editor: Editor | null, pages: HTMLElement | null = null) {
  const s = $state({ editor, pages });
  let progress!: ReturnType<typeof createReadingProgress>;
  stop = $effect.root(() => {
    progress = createReadingProgress(
      () => s.editor,
      () => s.pages,
    );
  });
  flushSync();
  return { s, read: () => progress.value };
}

afterEach(() => {
  stop();
  document.body.replaceChildren();
});

describe("how far down the document the view is", () => {
  it("reaches the end when the last block is in view, not the space after it", () => {
    const { view, editor } = text(["shown", "shown", "shown", "shown", "shown"]);
    const { read } = track(editor);
    expect(read()).toBe(0);
    scrollTo(view, 750);
    expect(read()).toBe(0.5);
    scrollTo(view, 1500);
    expect(read()).toBe(1);
  });

  it("measures to the last block on screen when the last section is folded", () => {
    const { view, editor } = text(["shown", "shown", "shown", "shown", "shown", null, null]);
    const { read } = track(editor);
    expect(read()).toBe(0);
    scrollTo(view, 750);
    expect(read()).toBe(0.5);
  });

  it("follows a .pmd's pages while they lie over the text, and the text again after", () => {
    const { view, editor } = text(["shown", "shown", "shown", "shown", "shown"]);
    const pages = scroller("pmd-pages", 500, 1500);
    pages.append(document.createElement("div"));
    const { s, read } = track(editor, pages);
    expect(read()).toBe(0);
    scrollTo(pages, 250);
    expect(read()).toBe(0.25);
    s.pages = null;
    flushSync();
    expect(read()).toBe(0);
    scrollTo(view, 1500);
    expect(read()).toBe(1);
  });

  it("is all read when everything fits, and nothing without an editor", () => {
    expect(track(text(["shown"]).editor).read()).toBe(1);
    stop();
    expect(track(null).read()).toBeNull();
  });
});
