// @vitest-environment happy-dom

import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { anchoredPlace } from "../../src/server/annotations/anchor-text";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { extractText } from "../../src/server/mcp/document-model";
import { anchoredRange, rangeReader, storedRangeStillMatches } from "../../src/server/positions";
import { toFlatOffset } from "../../src/shared/positions/types";
import type { Annotation } from "../../src/shared/types";

/**
 * A comment whose live ends met is taken to have lost its text (`anchoredPlace`),
 * also where words like its own stand at its stored range: after a deletion those
 * are a copy that slid there. That is safe only while no edit that KEEPS the text
 * makes the ends meet with the stored range still right, so each such edit is
 * tried here in a real editor. A block that is rebuilt leaves dead ends instead,
 * and those fall back to the stored range.
 */
type Find = (words: string) => number;
const EDITS: Record<string, (editor: Editor, at: Find) => unknown> = {
  "a heading": (e) => e.commands.toggleHeading({ level: 2 }),
  "a bullet list": (e) => e.commands.toggleBulletList(),
  "a quote": (e) => e.commands.toggleBlockquote(),
  "a code block": (e) => e.commands.toggleCodeBlock(),
  bold: (e, at) =>
    e
      .chain()
      .setTextSelection({ from: at("quick"), to: at(" fox") })
      .toggleBold()
      .run(),
  "Enter at the start": (e, at) => e.chain().setTextSelection(at("The quick")).splitBlock().run(),
  "Enter before it": (e, at) => e.chain().setTextSelection(at("quick")).splitBlock().run(),
  "Enter in it": (e, at) => e.chain().setTextSelection(at("brown")).splitBlock().run(),
  "Enter after it": (e, at) => e.chain().setTextSelection(at(" fox")).splitBlock().run(),
  "a line break before it": (e, at) => e.chain().setTextSelection(at("quick")).setHardBreak().run(),
  "a line break after it": (e, at) => e.chain().setTextSelection(at(" fox")).setHardBreak().run(),
  "joined to the block above": (e, at) =>
    e.chain().setTextSelection(at("The quick")).joinBackward().run(),
  "joined to the block below": (e, at) =>
    e
      .chain()
      .setTextSelection(at("END") + 3)
      .joinForward()
      .run(),
  "a rule after it": (e, at) => e.chain().setTextSelection(at(" fox")).setHorizontalRule().run(),
  "typed again": (e, at) =>
    e.commands.insertContentAt({ from: at("quick"), to: at(" fox") }, "quick brown"),
};

const SENTENCE = "The quick brown fox jumps END";
const FILES = {
  "between paragraphs": `First one.\n\n${SENTENCE}\n\nLast one.\n`,
  alone: `${SENTENCE}\n`,
  "in a list": `- First one.\n- ${SENTENCE}\n- Last one.\n`,
};

describe.each(Object.entries(FILES))("a comment's text that is kept: %s", (_name, markdown) => {
  it.each(Object.entries(EDITS))("%s", (_edit, run) => {
    const ydoc = new Y.Doc();
    loadMarkdown(ydoc, markdown);
    const editor = new Editor({
      extensions: [...buildSchemaExtensions(), Collaboration.configure({ document: ydoc })],
    });
    const words = "quick brown";
    const from = extractText(ydoc).indexOf(words);
    const anchored = anchoredRange(ydoc, toFlatOffset(from), toFlatOffset(from + words.length));
    if (!anchored.ok || !anchored.fullyAnchored) throw new Error("fixture did not anchor");
    const { range, relRange } = anchored;
    const ann = { id: "c", textSnapshot: words, range, relRange } as unknown as Annotation;

    const at: Find = (needle) => {
      let found = -1;
      editor.state.doc.descendants((node, pos) => {
        const index = node.isText && found === -1 ? (node.text ?? "").indexOf(needle) : -1;
        if (index !== -1) found = pos + index;
      });
      expect(found).toBeGreaterThan(-1);
      return found;
    };
    editor.commands.setTextSelection(at("brown"));
    run(editor, at);

    const text = extractText(ydoc);
    expect(text.replace(/\s+/g, " ")).toContain(words);
    const place = anchoredPlace(ann, rangeReader(ydoc, text));
    const met = place !== null && place.from === place.to;
    expect(met && storedRangeStillMatches(ann, text)).toBe(false);
    editor.destroy();
    ydoc.destroy();
  });
});
