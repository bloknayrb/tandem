// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import {
  AnnotationExtension,
  annotationPluginKey,
} from "../../src/client/editor/extensions/annotation";
import { AwarenessExtension } from "../../src/client/editor/extensions/awareness";
import {
  HeadingCollapseExtension,
  headingCollapseKey,
} from "../../src/client/editor/extensions/heading-collapse";
import {
  REVEAL_FLASH_CLASS,
  REVEAL_FLASH_FADING_CLASS,
  REVEAL_FLASH_HOLD_MS,
  REVEAL_FLASH_MS,
  RevealFlashExtension,
  revealFlashPluginKey,
} from "../../src/client/editor/extensions/reveal-flash";
import { revealFlatRange, revealRange, revealSpot } from "../../src/client/editor/reveal-range";
import { pmPosToFlatOffset } from "../../src/client/positions";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { extractText } from "../../src/server/mcp/document-model";
import {
  Y_MAP_ANNOTATIONS,
  Y_MAP_SELECTION,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants";
import { toFlatOffset, toPmPos } from "../../src/shared/positions/types";

/**
 * A reveal (annotation card click, next/prev, chat anchor click) must bring a
 * range into view without SELECTING it: a programmatic selection popped the
 * selection toolbar over the text under review, and the awareness plugin
 * published it to Claude as a selection the user made.
 */

const live: Editor[] = [];

function boundEditor() {
  const ydoc = new Y.Doc();
  loadMarkdown(ydoc, "# Title\n\nThe quick brown fox jumps.\n\nSecond paragraph here.\n");
  const editor = new Editor({
    extensions: [
      ...buildSchemaExtensions(),
      Collaboration.configure({ document: ydoc }),
      AwarenessExtension.configure({ ydoc }),
      RevealFlashExtension,
    ],
  });
  live.push(editor);
  const published = () =>
    ydoc.getMap(Y_MAP_USER_AWARENESS).get(Y_MAP_SELECTION) as
      | { from: number; to: number; selectedText?: string }
      | undefined;
  return { editor, published };
}

/** PM range of the first occurrence of `needle`. */
function rangeOf(editor: Editor, needle: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (found || !node.isText) return;
    const i = node.text!.indexOf(needle);
    if (i >= 0) found = { from: pos + i, to: pos + i + needle.length };
  });
  if (!found) throw new Error(`fixture lacks ${needle}`);
  return found;
}

function flashes(editor: Editor) {
  return revealFlashPluginKey.getState(editor.state)!.find();
}

beforeEach(() => {
  vi.useFakeTimers();
  // happy-dom lacks it; the reveal centres the range with it.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  for (const editor of live.splice(0)) editor.destroy();
  vi.useRealTimers();
});

describe("revealRange", () => {
  it("leaves a collapsed caret at the range start, never a selection", () => {
    const { editor } = boundEditor();
    const target = rangeOf(editor, "brown fox");
    revealRange(editor, target, "auto");
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBe(target.from);
  });

  it("replaces a user's earlier selection and publishes no selection to Claude", () => {
    const { editor, published } = boundEditor();
    // Seed a real published selection first: if the caret were already
    // collapsed at the target, `selection.eq` would short-circuit and nothing
    // would be written, so the assertion below would prove nothing.
    editor.commands.setTextSelection(rangeOf(editor, "Second paragraph"));
    vi.advanceTimersByTime(1000);
    expect(published()?.selectedText).toBe("Second paragraph");

    revealRange(editor, rangeOf(editor, "brown fox"), "auto");
    vi.advanceTimersByTime(1000);
    const rec = published();
    expect(rec).toBeDefined();
    expect(rec!.from).toBe(rec!.to);
    expect(rec!.selectedText).toBeUndefined();
  });

  it("tints the range briefly, then clears it", () => {
    const { editor } = boundEditor();
    const target = rangeOf(editor, "brown fox");
    revealRange(editor, target, "auto");
    const all = flashes(editor);
    expect(all).toHaveLength(1);
    const [deco] = all;
    expect(deco.from).toBe(target.from);
    expect(deco.to).toBe(target.to);
    const span = () => editor.view.dom.querySelector(`.${REVEAL_FLASH_CLASS}`);
    expect(span()?.textContent).toBe("brown fox");
    expect(span()?.classList.contains(REVEAL_FLASH_FADING_CLASS)).toBe(false);
    // The fade is a phase in plugin state, not a CSS animation a redraw restarts.
    vi.advanceTimersByTime(REVEAL_FLASH_HOLD_MS);
    expect(span()?.classList.contains(REVEAL_FLASH_FADING_CLASS)).toBe(true);
    expect(flashes(editor).map((d) => [d.from, d.to])).toEqual([[target.from, target.to]]);
    vi.advanceTimersByTime(REVEAL_FLASH_MS - REVEAL_FLASH_HOLD_MS);
    expect(flashes(editor)).toHaveLength(0);
  });

  it("still clears when the plugin views are rebuilt mid-flash (plugin set changed)", () => {
    // No Collaboration here: y-sync's own rebuilt view re-renders the whole doc,
    // which drops the flash for the separate, accepted remote-replace reason.
    const editor = new Editor({
      extensions: [...buildSchemaExtensions(), RevealFlashExtension],
      content: "<p>The quick brown fox jumps.</p>",
    });
    live.push(editor);
    revealRange(editor, rangeOf(editor, "brown fox"), "auto");
    // A plugin-set change rebuilds every plugin view without calling update().
    editor.registerPlugin(new Plugin({ key: new PluginKey("revealFlashRebuildProbe") }));
    expect(flashes(editor)).toHaveLength(1);
    vi.advanceTimersByTime(REVEAL_FLASH_MS);
    expect(flashes(editor)).toHaveLength(0);
  });

  it("a second reveal replaces the first flash, and the first's timer leaves it alone", () => {
    const { editor } = boundEditor();
    revealRange(editor, rangeOf(editor, "brown fox"), "auto");
    vi.advanceTimersByTime(REVEAL_FLASH_MS - 100);
    const second = rangeOf(editor, "Second paragraph");
    revealRange(editor, second, "auto");
    expect(flashes(editor).map((d) => [d.from, d.to])).toEqual([[second.from, second.to]]);
    vi.advanceTimersByTime(200); // the first flash's timer fires here
    expect(flashes(editor)).toHaveLength(1);
    vi.advanceTimersByTime(REVEAL_FLASH_MS);
    expect(flashes(editor)).toHaveLength(0);
  });

  it("a point reveal scrolls to its own place, not to an earlier reveal's flash", () => {
    const { editor } = boundEditor();
    revealRange(editor, rangeOf(editor, "brown fox"), "auto");
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    const at = rangeOf(editor, "Second paragraph").from;
    revealRange(editor, { from: at, to: at }, "auto");
    const scrolled = vi.mocked(Element.prototype.scrollIntoView).mock.contexts;
    expect(scrolled.map((el) => (el as Element).textContent)).toEqual(["Second paragraph here."]);
  });

  it("the flash follows a local edit before it", () => {
    const { editor } = boundEditor();
    const target = rangeOf(editor, "brown fox");
    revealRange(editor, target, "auto");
    editor.view.dispatch(editor.state.tr.insertText("XY", 1));
    const [deco] = flashes(editor);
    expect([deco.from, deco.to]).toEqual([target.from + 2, target.to + 2]);
  });

  it("revealFlatRange (chat anchors) converts flat offsets and reveals the same span", () => {
    const { editor } = boundEditor();
    const target = rangeOf(editor, "brown fox");
    const flat = (pos: number) => pmPosToFlatOffset(editor.state.doc, toPmPos(pos));
    revealFlatRange(editor, { from: flat(target.from), to: flat(target.to) }, "auto");
    expect(editor.state.selection.empty).toBe(true);
    expect(flashes(editor).map((d) => [d.from, d.to])).toEqual([[target.from, target.to]]);
  });

  it("tints an annotation's span in place, never re-parenting it", () => {
    // The flash's class merges onto the annotation decoration's span over the
    // same text; the CSS layers the tint as an inset box-shadow above that
    // span's own background (the "reveal flash CSS" block below). A wrapper
    // span (`nodeName`) was tried and failed: ProseMirror placed it OUTSIDE the
    // annotation's span, whose background then covered the tint, and adding or
    // removing it moved the annotation's span, which replays its pulse.
    const ydoc = new Y.Doc();
    loadMarkdown(ydoc, "The quick brown fox jumps.\n");
    const editor = new Editor({
      extensions: [
        ...buildSchemaExtensions(),
        Collaboration.configure({ document: ydoc }),
        AnnotationExtension.configure({ ydoc }),
        RevealFlashExtension,
      ],
    });
    live.push(editor);
    const at = extractText(ydoc).indexOf("brown fox");
    ydoc.getMap(Y_MAP_ANNOTATIONS).set("ann-1", {
      id: "ann-1",
      type: "highlight",
      color: "yellow",
      status: "pending",
      content: "",
      author: "user",
      timestamp: Date.now(),
      range: { from: toFlatOffset(at), to: toFlatOffset(at + "brown fox".length) },
    });
    editor.view.dispatch(editor.state.tr.setMeta(annotationPluginKey, true));
    const annSpan = () => editor.view.dom.querySelector("[data-annotation-id='ann-1']");
    const before = annSpan();
    expect(before?.textContent, "precondition: the annotation is painted").toBe("brown fox");
    const parent = before?.parentElement;

    revealRange(editor, rangeOf(editor, "brown fox"), "auto");
    expect(annSpan()?.classList.contains(REVEAL_FLASH_CLASS)).toBe(true);
    expect(annSpan()?.getAttribute("style")).toContain("background");
    expect(annSpan()?.parentElement, "no wrapper inserted around the annotation").toBe(parent);
    vi.advanceTimersByTime(REVEAL_FLASH_HOLD_MS);
    expect(annSpan()?.classList.contains(REVEAL_FLASH_FADING_CLASS)).toBe(true);
    vi.advanceTimersByTime(REVEAL_FLASH_MS - REVEAL_FLASH_HOLD_MS);
    expect(annSpan()?.classList.contains(REVEAL_FLASH_CLASS)).toBe(false);
    expect(annSpan()?.parentElement).toBe(parent);
  });

  it("parks a text caret, never a node selection, at a boundary before an atom", () => {
    // `Selection.near` searches forward first and would select the rule as a
    // NodeSelection, a non-empty selection (PR 2667's third review).
    const editor = new Editor({
      extensions: [...buildSchemaExtensions(), RevealFlashExtension],
      content: "<p>Before</p><hr><p>After</p>",
    });
    live.push(editor);
    let beforeRule = -1;
    editor.state.doc.forEach((node, offset) => {
      if (node.type.name === "horizontalRule") beforeRule = offset;
    });
    expect(beforeRule, "fixture: the rule exists").toBeGreaterThan(0);
    revealRange(editor, { from: beforeRule, to: beforeRule + 1 }, "auto");
    expect(editor.state.selection).toBeInstanceOf(TextSelection);
    expect(editor.state.selection.empty).toBe(true);
  });

  it("does not throw when the editor is destroyed before the flash clears", () => {
    const { editor } = boundEditor();
    revealRange(editor, rangeOf(editor, "brown fox"), "auto");
    editor.destroy();
    expect(() => vi.advanceTimersByTime(REVEAL_FLASH_MS)).not.toThrow();
  });
});

/**
 * The flash's class is merged onto whatever span already decorates that text
 * (an annotation's, an authorship run's): ProseMirror orders inline decorations
 * by position, so no wrapper element keeps it on a span of its own. A flash
 * rule that sets `background` therefore competes with that span's own — a
 * highlight's inline `style` hides it, and the active-annotation rule makes it
 * flicker (PR 2667's second review). The tint has to layer (an inset
 * box-shadow), so no flash rule may touch `background`.
 */
describe("reveal flash CSS", () => {
  const css = readFileSync(
    join(__dirname, "..", "..", "src", "client", "editor", "editor.css"),
    "utf8",
  );
  const flashRules = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)]
    .filter(([, selector]) => selector.includes(REVEAL_FLASH_CLASS))
    .map(([, selector, body]) => ({ selector: selector.trim(), body }));

  it("finds the flash rules (so the checks below cannot pass vacuously)", () => {
    expect(flashRules.length).toBeGreaterThanOrEqual(2);
  });

  it("never sets a background on the flash, which shares the annotation's span", () => {
    for (const { selector, body } of flashRules) {
      expect(body, selector).not.toMatch(/(^|[\s;])background(-color)?\s*:/);
    }
  });

  it("puts the fade's transition on the fading rule, where it outranks [data-tandem-author]", () => {
    const fading = flashRules.find(
      (r) => r.selector === `.ProseMirror .${REVEAL_FLASH_CLASS}.${REVEAL_FLASH_FADING_CLASS}`,
    );
    expect(fading?.body).toMatch(/transition\s*:\s*box-shadow/);
  });
});

describe("revealSpot", () => {
  it("tints and centres the range without moving the caret or taking focus", () => {
    const { editor } = boundEditor();
    const target = rangeOf(editor, "brown fox");
    const caret = rangeOf(editor, "Second").from;
    editor.commands.setTextSelection(caret);
    const input = document.body.appendChild(document.createElement("input"));
    input.focus();
    const flat = {
      from: pmPosToFlatOffset(editor.state.doc, toPmPos(target.from)),
      to: pmPosToFlatOffset(editor.state.doc, toPmPos(target.to)),
    };
    revealSpot(editor, flat);
    expect(flashes(editor).map((d) => [d.from, d.to])).toEqual([[target.from, target.to]]);
    expect(editor.state.selection.from).toBe(caret);
    expect(editor.state.selection.empty).toBe(true);
    expect(document.activeElement).toBe(input);
    input.remove();
    // The text itself, since its paragraph can be taller than the window.
    const scrolled = vi.mocked(Element.prototype.scrollIntoView).mock.contexts;
    expect(scrolled.map((el) => (el as Element).textContent)).toEqual(["brown fox"]);
  });

  it("is only for the document on screen", () => {
    const app = readFileSync(join(process.cwd(), "src/client/App.svelte"), "utf-8");
    expect(app.match(/revealSpot\(/g)).toHaveLength(1);
    expect(app).toContain("id === yjsSync.activeTabId && revealSpot(editor, range)");
  });

  it("does nothing without an editor", () => {
    expect(() => revealSpot(null, { from: 0, to: 3 })).not.toThrow();
  });
});

/**
 * Text inside a collapsed section is not drawn, so a reveal has to open what
 * hides its range first, and nothing else: opening a section is saved.
 */
describe("a reveal opens the collapsed sections its range covers", () => {
  function collapsible(markdown: string) {
    const ydoc = new Y.Doc();
    loadMarkdown(ydoc, markdown);
    const editor = new Editor({
      extensions: [
        ...buildSchemaExtensions(),
        Collaboration.configure({ document: ydoc }),
        RevealFlashExtension,
        HeadingCollapseExtension.configure({ filePath: null }),
      ],
    });
    live.push(editor);
    const state = () => headingCollapseKey.getState(editor.state)!;
    const hashOf = (title: string) => {
      const pos = rangeOf(editor, title).from - 1;
      return state().headings.find((h) => h.pos === pos)!.hash;
    };
    const collapse = (title: string) =>
      editor.view.dispatch(
        editor.state.tr.setMeta(headingCollapseKey, { type: "toggle", hash: hashOf(title) }),
      );
    const collapsed = (title: string) => state().collapsed.has(hashOf(title));
    return { editor, collapse, collapsed };
  }
  const DOC = "# One\n\nAlpha text.\n\n# Two\n\nBeta text.\n\n# Three\n\nGamma text.\n";

  it("a range inside a collapsed section opens it", () => {
    const { editor, collapse, collapsed } = collapsible(DOC);
    collapse("Two");
    expect(collapsed("Two")).toBe(true);
    const r = rangeOf(editor, "Beta");
    revealRange(editor, r, "auto");
    expect(collapsed("Two")).toBe(false);
  });

  it("a range that starts on the collapsed heading and runs into its section opens it", () => {
    const { editor, collapse, collapsed } = collapsible(DOC);
    collapse("Two");
    revealRange(
      editor,
      { from: rangeOf(editor, "Two").from, to: rangeOf(editor, "Beta").to },
      "auto",
    );
    expect(collapsed("Two")).toBe(false);
  });

  it("a range from drawn text across a whole collapsed section opens it", () => {
    const { editor, collapse, collapsed } = collapsible(DOC);
    collapse("Two");
    revealRange(
      editor,
      { from: rangeOf(editor, "Alpha").from, to: rangeOf(editor, "Gamma").to },
      "auto",
    );
    expect(collapsed("Two")).toBe(false);
  });

  it("a range that only touches the hidden text's edge opens nothing", () => {
    const { editor, collapse, collapsed } = collapsible(DOC);
    collapse("Two");
    const heading = rangeOf(editor, "Two");
    // The heading's own text: drawn, so nothing to open.
    revealRange(editor, { from: heading.from, to: heading.to }, "auto");
    expect(collapsed("Two")).toBe(true);
    // Heading text plus its line break (Shift+Down from the heading): the end
    // sits at the first hidden paragraph's start and covers none of its text.
    revealRange(editor, { from: heading.from, to: rangeOf(editor, "Beta").from }, "auto");
    expect(collapsed("Two")).toBe(true);
    // A range that ends where the collapsed section's heading begins.
    revealRange(editor, { from: rangeOf(editor, "Alpha").from, to: heading.from - 1 }, "auto");
    expect(collapsed("Two")).toBe(true);
  });

  it("a point inside a collapsed section opens it", () => {
    const { editor, collapse, collapsed } = collapsible(DOC);
    collapse("Two");
    const at = rangeOf(editor, "Beta").from + 1;
    revealRange(editor, { from: at, to: at }, "auto");
    expect(collapsed("Two")).toBe(false);
  });

  it("revealSpot opens the section and still tints the range", () => {
    const { editor, collapse, collapsed } = collapsible(DOC);
    collapse("Two");
    const target = rangeOf(editor, "Beta");
    revealSpot(editor, {
      from: pmPosToFlatOffset(editor.state.doc, toPmPos(target.from)),
      to: pmPosToFlatOffset(editor.state.doc, toPmPos(target.to)),
    });
    expect(collapsed("Two")).toBe(false);
    // The tint rides a transaction taken AFTER the expand: one built on the
    // state from before it is refused by ProseMirror as a mismatched transaction.
    expect(flashes(editor).map((d) => [d.from, d.to])).toEqual([[target.from, target.to]]);
  });
});
