// @vitest-environment happy-dom

import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { AnnotationAutoDismiss } from "../../src/client/editor/extensions/annotation-auto-dismiss";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";
import { undoHistoryOf } from "../../src/client/editor/text-undo-manager";
import { flatOffsetToPmPos, pmDocFlatText } from "../../src/client/positions";
import { bumpContentGeneration } from "../../src/server/documents/content-generation";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { extractText } from "../../src/server/mcp/document-model";
import { refreshRange } from "../../src/server/positions";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants";
import { withBrowser, withMcp, withReload } from "../../src/shared/origins";
import { anchorFlatRange } from "../../src/shared/positions/ydoc";
import type { Annotation } from "../../src/shared/types";
import { off } from "../helpers/positions";
import { mulberry32 } from "../helpers/prng";
import { makeAnnotation } from "../helpers/ydoc-factory";

/**
 * Ctrl+Z reaches an edit made in an editor that has closed since (a tab switch,
 * the source view), so what it needs to know about the comments must too. Else
 * the text comes back, and the comment on it stays dismissed.
 */

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const live: { close: () => void }[] = [];
afterEach(() => {
  for (const session of live.splice(0)) session.close();
});

/** A document with comments on `words`, and an editor on it that can be replaced. */
function commented(markdown: string, ...words: string[]) {
  const ydoc = new Y.Doc();
  ydoc.clientID = 1;
  loadMarkdown(ydoc, markdown);
  const show = () => {
    const made = new Editor({
      extensions: [
        ...buildSchemaExtensions(),
        editorCollaboration(ydoc),
        AnnotationAutoDismiss.configure({ ydoc }),
      ],
    });
    // As `Editor.svelte` does at once (#2167). y-tiptap does not write a first
    // change that leaves the document empty.
    made.view.dispatch(made.state.tr);
    return made;
  };
  let editor = show();
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const flat = () => pmDocFlatText(editor.state.doc);
  const place = (text: string, end = false) => {
    const i = flat().indexOf(text);
    if (i < 0) throw new Error(`no "${text}" in ${flat()}`);
    return flatOffsetToPmPos(editor.state.doc, off(i + (end ? text.length : 0)));
  };
  for (const word of words) {
    const from = flat().indexOf(word);
    const range = { from: off(from), to: off(from + word.length) };
    const relRange = anchorFlatRange(ydoc, range.from, range.to);
    if (from < 0 || !relRange) throw new Error(`no anchor on "${word}"`);
    // As the browser makes them: without the words, which only the server adds.
    withBrowser(ydoc, () =>
      map.set(word, makeAnnotation({ id: word, author: "user", range, relRange })),
    );
  }
  const session = {
    ydoc,
    map,
    editor: () => editor,
    /** One edit that a single Ctrl+Z takes back. */
    async edit(change: (editor: Editor) => unknown) {
      undoHistoryOf(ydoc).stopCapturing();
      change(editor);
      await settle();
    },
    remove: (text: string) =>
      session.edit((e) => e.commands.deleteRange({ from: place(text), to: place(text, true) })),
    enter: (before: string) =>
      session.edit((e) => e.chain().setTextSelection(place(before)).splitBlock().run()),
    async go(...ways: ("undo" | "redo")[]) {
      for (const way of ways) {
        editor.commands[way]();
        await settle();
      }
    },
    swap() {
      editor.destroy();
      editor = show();
    },
    close: () => editor.destroy(),
    /** The words each comment is on for the server and every other window, or its status. */
    comments() {
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
      const text = extractText(other);
      return Object.fromEntries(
        [...other.getMap<Annotation>(Y_MAP_ANNOTATIONS)].map(([id, record]) => {
          if (record.status !== "pending") return [id, `(${record.status})`];
          const { range } = refreshRange(record, other).annotation;
          return [id, text.slice(range.from, range.to)];
        }),
      );
    },
  };
  live.push(session);
  return session;
}

describe("a comment on text that was deleted in an earlier editor", () => {
  it("comes back with its text, goes with a redo, and comes back again", async () => {
    const s = commented("Alpha beta gamma.\n", "beta");
    await s.remove("beta");
    expect(s.comments()).toEqual({ beta: "(dismissed)" });
    s.swap();
    await s.go("undo");
    expect(s.comments()).toEqual({ beta: "beta" });
    s.swap();
    await s.go("redo");
    expect(s.comments()).toEqual({ beta: "(dismissed)" });
    s.swap();
    await s.go("undo");
    expect(s.comments()).toEqual({ beta: "beta" });
  });

  it("comes back on all its words when they went in two steps, one in each editor", async () => {
    const s = commented("First.\n\nFour five six.\n", "Four five");
    await s.remove("Four ");
    s.swap();
    await s.edit((e) => e.chain().selectAll().deleteSelection().run());
    expect(s.comments()).toEqual({ "Four five": "(dismissed)" });
    s.swap();
    await s.go("undo", "undo");
    expect(pmDocFlatText(s.editor().state.doc)).toBe("First.\nFour five six.");
    expect(s.comments()).toEqual({ "Four five": "Four five" });
  });

  it("keeps its words when Enter in front of them is undone and redone", async () => {
    const s = commented("Start. The quick brown fox jumps.\n", "brown fox");
    await s.enter("The");
    for (const way of ["undo", "redo", "undo"] as const) {
      s.swap();
      await s.go(way);
      expect(s.comments()).toEqual({ "brown fox": "brown fox" });
    }
  });

  it.each([
    ["dismissed by hand", { status: "dismissed", dismissReason: undefined }],
    ["accepted", { status: "accepted", dismissReason: undefined }],
    ["dismissed by Claude", { status: "dismissed", resolvedBy: "claude" }],
  ] as const)("stays as it is when it was %s since", async (_name, change) => {
    const s = commented("Alpha beta gamma.\n", "beta");
    await s.remove("beta");
    const since = { ...s.map.get("beta"), ...change } as Annotation;
    s.swap();
    withMcp(s.ydoc, () => s.map.set("beta", since));
    await s.go("undo");
    expect(s.map.get("beta")).toEqual(since);
  });

  it("stays removed when it was removed since", async () => {
    const s = commented("Alpha beta gamma.\n", "beta");
    await s.remove("beta");
    s.swap();
    withBrowser(s.ydoc, () => s.map.delete("beta"));
    await s.go("undo");
    expect(s.map.size).toBe(0);
  });
});

it("a comment does not grow back to words it had before the file was replaced", async () => {
  const s = commented("Alpha gamma delta end.\n", "gamma delta");
  await s.remove("delta");
  s.swap();
  withReload(s.ydoc, () => {
    bumpContentGeneration(s.ydoc);
    loadMarkdown(s.ydoc, "Alpha gamma delta end.\n");
    const at = extractText(s.ydoc).indexOf("gamma ");
    const range = { from: off(at), to: off(at + 6) };
    const relRange = anchorFlatRange(s.ydoc, range.from, range.to);
    s.map.set("gamma delta", { ...s.map.get("gamma delta"), range, relRange } as Annotation);
  });
  expect(s.comments()).toEqual({ "gamma delta": "gamma " });
  await s.remove("gamma delta");
  await s.go("undo");
  expect(s.comments()).toEqual({ "gamma delta": "gamma " });
});

describe("random sessions", () => {
  const RUNS = Number(process.env.UNDO_FUZZ_RUNS ?? 30);

  /** The comments after each step, in one editor or with a new one for every step. */
  async function session(seed: number, swaps: boolean) {
    const next = mulberry32(seed * 7919);
    const below = (n: number) => Math.floor(next() * n);
    const words = ["beta gamma", "Four five", "item two"];
    const s = commented(
      "Alpha beta gamma.\n\nFour five six.\n\n- item one\n- item two\n",
      ...words,
    );
    const seen: unknown[] = [];
    for (let i = 8 + below(16); i > 0; i--) {
      const pick = next();
      const { doc } = s.editor().state;
      const places: number[] = [];
      doc.descendants((node, pos) => {
        for (let j = 0; node.isTextblock && j <= node.content.size; j++) places.push(pos + 1 + j);
      });
      const [a, b] = [below(places.length), below(places.length)].sort((x, y) => x - y);
      const from = places[a];
      const to = places[pick < 0.6 ? Math.min(a + 6, b) : b];
      if (swaps) s.swap();
      if (pick < 0.3) await s.go("undo");
      else if (pick < 0.4) await s.go("redo");
      else if (pick < 0.7) await s.edit((e) => e.commands.deleteRange({ from, to }));
      else if (pick < 0.85) {
        await s.edit((e) => e.chain().setTextSelection(from).splitBlock().run());
      } else await s.edit((e) => e.view.dispatch(e.state.tr.insertText("xy", from)));
      seen.push({ text: pmDocFlatText(s.editor().state.doc), ...s.comments() });
    }
    return seen;
  }

  it("end the same with a new editor for every step as in one editor", async () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      expect(await session(seed, true), `seed ${seed}`).toEqual(await session(seed, false));
    }
  });
});
