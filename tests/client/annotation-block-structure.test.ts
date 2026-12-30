// @vitest-environment happy-dom

import { type ChainedCommands, Editor } from "@tiptap/core";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { AnnotationAutoDismiss } from "../../src/client/editor/extensions/annotation-auto-dismiss";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";
import {
  flatOffsetToPmPos,
  pmDocFlatText,
  pmPosToFlatOffset,
  relRangeToPmPositions,
} from "../../src/client/positions";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { extractText } from "../../src/server/mcp/document-model";
import { refreshRange } from "../../src/server/positions";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants";
import { withMcp } from "../../src/shared/origins";
import { anchorFlatRange } from "../../src/shared/positions/ydoc";
import type { Annotation } from "../../src/shared/types";
import { off } from "../helpers/positions";

/**
 * A comment keeps its words when the user's edit rebuilds the block around them.
 *
 * y-prosemirror writes such an edit (Enter, a join, a heading, Shift+Enter) by
 * deleting the text after it and inserting the same characters again, so every
 * anchor on them collapses: pressing Enter anywhere before a comment's words in
 * their paragraph took its highlight away. Each edit runs in a real editor, and
 * is then undone and redone.
 */

const WORDS = "brown fox";
const SENTENCE = "Start. The quick brown fox jumps END";
const PARAGRAPHS = `First.\n\n${SENTENCE}\n\nLast.\n`;

const live: Editor[] = [];
afterEach(() => {
  for (const e of live.splice(0)) e.destroy();
});

interface Words {
  words?: string;
  after?: string;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** An editor over `markdown` with a comment on `words` (its copy from `after` on). */
function commented(
  markdown: string,
  { words = WORDS, after = "", ...extra }: Partial<Annotation> & Words = {},
) {
  const ydoc = new Y.Doc();
  loadMarkdown(ydoc, markdown);
  const editor = new Editor({
    extensions: [
      ...buildSchemaExtensions(),
      editorCollaboration(ydoc),
      AnnotationAutoDismiss.configure({ ydoc }),
    ],
  });
  live.push(editor);
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  const flat = () => pmDocFlatText(editor.state.doc);
  const from = flat().indexOf(words, flat().indexOf(after));
  if (from < 0) throw new Error(`no "${words}"`);
  const range = { from: off(from), to: off(from + words.length) };
  const relRange = anchorFlatRange(ydoc, range.from, range.to);
  if (!relRange) throw new Error("anchor did not mint");
  const seeded: Annotation = {
    id: "c1",
    author: "claude",
    type: "comment",
    audience: "outbound",
    range,
    relRange,
    content: "Why brown?",
    status: "pending",
    timestamp: 1,
    textSnapshot: words,
    ...extra,
  } as Annotation;
  map.set("c1", seeded);
  const get = () => map.get("c1") as Annotation;
  /** The words under the anchor, which is what the highlight is drawn on. */
  const highlighted = () => {
    const { relRange: rel, status } = get();
    const at = rel && relRangeToPmPositions(ydoc, editor.state.doc, rel);
    if (!at || status !== "pending") return `(${status}, ${at ? "anchored" : "no anchor"})`;
    const { doc } = editor.state;
    return flat().slice(pmPosToFlatOffset(doc, at.from), pmPosToFlatOffset(doc, at.to));
  };
  /** Where `words` start in the editor's own positions. */
  const at = (words: string) => {
    const i = flat().indexOf(words);
    if (i < 0) throw new Error(`no "${words}"`);
    return flatOffsetToPmPos(editor.state.doc, off(i));
  };
  const { undoManager } = yUndoPluginKey.getState(editor.state) as { undoManager: Y.UndoManager };
  return { ydoc, editor, map, get, highlighted, at, undoManager, seeded };
}
type Env = ReturnType<typeof commented>;

/** `run` with the cursor before `words`. */
const before =
  (words: string, run: (chain: ChainedCommands) => ChainedCommands) =>
  ({ editor, at }: Env) =>
    run(editor.chain().setTextSelection(at(words))).run();
const cut =
  (from: string, to: string) =>
  ({ editor, at }: Env) =>
    editor.commands.deleteRange({ from: at(from), to: at(to) });

const EDITS: Record<string, { edit: (env: Env) => unknown; file?: string; after?: string }> = {
  "Enter right before the words": { edit: before("brown", (c) => c.splitBlock()) },
  "Enter earlier in the paragraph": { edit: before("The", (c) => c.splitBlock()) },
  "Enter at the start of the paragraph": { edit: before("Start", (c) => c.splitBlock()) },
  "Enter after the words": { edit: before("jumps", (c) => c.splitBlock()) },
  "Enter inside the words": {
    edit: before("fox", (c) => c.splitBlock()),
    after: "brown \nfox",
  },
  "Enter twice before the change is written": {
    edit: (env) => {
      before("The", (c) => c.splitBlock())(env);
      before("quick", (c) => c.splitBlock())(env);
    },
  },
  "Shift+Enter before the words": { edit: before("The", (c) => c.setHardBreak()) },
  "a line break taken out": {
    file: "Start.\\\nThe quick brown fox jumps\n",
    edit: ({ editor, at }) => editor.commands.deleteRange({ from: at("The") - 1, to: at("The") }),
  },
  "joined to the block above": { edit: before("Start", (c) => c.joinBackward()) },
  "joined with the block below": { edit: before("Last", (c) => c.joinBackward()) },
  "a deletion from the paragraph above": { edit: cut("rst.", "The") },
  "a deletion into the paragraph below": { edit: cut("END", "ast.") },
  "a deletion from inside the words into the next paragraph": {
    edit: cut("ox jumps", "ast."),
    after: "brown f",
  },
  "two paragraphs pasted before the words": {
    edit: before("The", (c) => c.insertContent("<p>one</p><p>two</p>")),
  },
  "a heading": { edit: before("The", (c) => c.toggleHeading({ level: 2 })) },
  "a bullet list": { edit: before("The", (c) => c.toggleBulletList()) },
  "a quote": { edit: before("The", (c) => c.toggleBlockquote()) },
  "a code block": { edit: before("The", (c) => c.toggleCodeBlock()) },
  "Enter in a list item": {
    file: `- ${SENTENCE}\n- two\n`,
    edit: before("The", (c) => c.splitListItem("listItem")),
  },
  "a list item indented": {
    file: `- one\n- ${SENTENCE}\n`,
    edit: before("The", (c) => c.sinkListItem("listItem")),
  },
};

describe("a comment keeps its words when its block is rebuilt", () => {
  for (const [name, { edit, file = PARAGRAPHS, after = WORDS }] of Object.entries(EDITS)) {
    it(`${name}, undone and redone`, async () => {
      const env = commented(file);
      env.undoManager.stopCapturing();
      edit(env);
      await settle();
      expect(env.highlighted()).toBe(after);
      env.undoManager.undo();
      await settle();
      expect(env.highlighted()).toBe(WORDS);
      env.undoManager.redo();
      await settle();
      expect(env.highlighted()).toBe(after);
    });
  }

  /** Undo or redo one step at a time, letting each be written. */
  async function step(env: Env, ...ways: ("undo" | "redo")[]) {
    for (const way of ways) {
      env.undoManager[way]();
      await settle();
    }
  }
  /** One edit that a single Ctrl+Z takes back. */
  async function alone(env: Env, edit: (env: Env) => unknown) {
    env.undoManager.stopCapturing();
    edit(env);
    await settle();
  }

  it("undone, a comment over two blocks has its words back", async () => {
    const env = commented("Start. The quick brown\n\nfox jumps\n", { words: "brown\nfox" });
    await alone(
      env,
      before("The", (c) => c.splitBlock()),
    );
    await step(env, "undo");
    expect(env.highlighted()).toBe("brown\nfox");
  });

  it("undone, a comment the user typed in keeps the words it had by then", async () => {
    const env = commented(PARAGRAPHS);
    await alone(
      env,
      before("fox", (c) => c.insertContent("big ")),
    );
    await alone(
      env,
      before("The", (c) => c.splitBlock()),
    );
    await step(env, "undo");
    expect(env.highlighted()).toBe("brown big fox");
    await step(env, "redo");
    expect(env.highlighted()).toBe("brown big fox");
  });

  it("undone, a comment is on its own copy of a repeated word", async () => {
    const env = commented("Start. a fox b fox c fox\n", { words: "fox", after: "b fox" });
    await alone(
      env,
      before("a fox", (c) => c.splitBlock()),
    );
    await step(env, "undo");
    expect(env.highlighted()).toBe("fox");
    const { relRange } = env.get();
    const at = relRange && relRangeToPmPositions(env.ydoc, env.editor.state.doc, relRange);
    expect(at?.from).toBe(env.at("b fox") + 2);
  });

  it("undone, words deleted before the Enter are highlighted again", async () => {
    const env = commented(PARAGRAPHS);
    await alone(env, cut("brown", "own fox"));
    await alone(
      env,
      before("The", (c) => c.splitBlock()),
    );
    expect(env.highlighted()).toBe("own fox");
    await step(env, "undo", "undo");
    expect(env.highlighted()).toBe(WORDS);
  });

  it("undone, a comment that ends at the edge of the next block follows that block", async () => {
    const env = commented("The quick brown fox\n\n- alpha\n", { words: "brown fox\n" });
    await alone(
      env,
      before("alpha", (c) => c.toggleBlockquote()),
    );
    expect(env.highlighted()).toBe("brown fox\n");
    await step(env, "undo");
    expect(env.highlighted()).toBe("brown fox\n");
  });

  it("undoing the typing of the words after an Enter still dismisses the comment", async () => {
    const env = commented("Start. The jumps\n", { words: "The" });
    await alone(
      env,
      before("jumps", (c) => c.insertContent("purple cow ")),
    );
    const flat = pmDocFlatText(env.editor.state.doc);
    const from = flat.indexOf("purple cow");
    const range = { from: off(from), to: off(from + 10) };
    const relRange = anchorFlatRange(env.ydoc, range.from, range.to);
    env.map.set("c1", { ...env.seeded, range, relRange, textSnapshot: "purple cow" });
    await alone(
      env,
      before("The", (c) => c.splitBlock()),
    );
    await step(env, "undo");
    expect(env.highlighted()).toBe("purple cow");
    await step(env, "undo");
    expect(env.get().status).toBe("dismissed");
  });

  it("undoing the typing of a word that is also elsewhere dismisses the comment", async () => {
    const env = commented("A fox jumps\n", { words: "fox" });
    await alone(
      env,
      before("jumps", (c) => c.insertContent("fox ")),
    );
    const from = pmDocFlatText(env.editor.state.doc).lastIndexOf("fox");
    const range = { from: off(from), to: off(from + 3) };
    const relRange = anchorFlatRange(env.ydoc, range.from, range.to);
    env.map.set("c1", { ...env.seeded, range, relRange });
    await alone(
      env,
      before("fox", (c) => c.splitBlock()),
    );
    await step(env, "undo");
    expect(env.highlighted()).toBe("fox");
    await step(env, "undo");
    expect(env.editor.getText()).toBe("A fox jumps");
    expect(env.get().status).toBe("dismissed");
    await step(env, "redo");
    expect(env.highlighted()).toBe("fox");
  });

  it("undoing a move after an Enter goes back to the words as they were before the move", async () => {
    const env = commented(PARAGRAPHS);
    await alone(
      env,
      before("The", (c) => c.splitBlock()),
    );
    await alone(
      env,
      before("fox", (c) => c.insertContent("big ")),
    );
    expect(env.highlighted()).toBe("brown big fox");
    await alone(env, ({ editor, at }) => {
      const { tr } = editor.state;
      const from = at("brown");
      const words = editor.state.doc.slice(from, from + "brown big fox".length);
      tr.deleteRange(from, from + "brown big fox".length);
      editor.view.dispatch(tr.insert(tr.mapping.map(at("Last.")), words.content));
    });
    expect(env.highlighted()).toBe("brown big fox");
    await step(env, "undo");
    expect(env.highlighted()).toBe("brown big fox");
    const { doc } = env.editor.state;
    const at = relRangeToPmPositions(env.ydoc, doc, env.get().relRange!);
    expect(at?.from).toBe(env.at("brown big fox"));
    await step(env, "undo");
    await step(env, "undo");
    expect(env.highlighted()).toBe(WORDS);
  });

  it("words over two blocks that Claude edited, undone away, come back on a redo", async () => {
    const env = commented("Start. END\n", { words: "Start" });
    env.undoManager.stopCapturing();
    before("END", (c) => c.insertContent("<p>one brown</p><p>fox two</p>"))(env);
    await settle();
    const words = "brown\nfox";
    const from = pmDocFlatText(env.editor.state.doc).indexOf(words);
    const range = { from: off(from), to: off(from + words.length) };
    const relRange = anchorFlatRange(env.ydoc, range.from, range.to);
    env.map.set("c1", { ...env.seeded, range, relRange, textSnapshot: undefined });
    // Within the same undo step, so one undo takes the words and the Enter.
    before("brown", (c) => c.splitBlock())(env);
    await settle();
    const line = env.ydoc
      .getXmlFragment("default")
      .toArray()
      .map((block) => (block as Y.XmlElement).get(0))
      .find((t): t is Y.XmlText => t instanceof Y.XmlText && t.toString().includes("fox"));
    if (!line) throw new Error("no line");
    withMcp(env.ydoc, () => line.delete(line.toString().indexOf("ox"), 1));
    await settle();
    expect(env.highlighted()).toBe("brown\nfx");
    await step(env, "undo");
    expect(env.get().status).toBe("dismissed");
    await step(env, "redo");
    expect(env.highlighted()).toBe("brown\nfx");
  });

  it("Claude's unchecked suggestion is not stretched by a second edit in the same tick", async () => {
    const env = commented(PARAGRAPHS, { suggestedText: "red fox", textSnapshot: undefined });
    before("The", (c) => c.splitBlock())(env);
    before("fox", (c) => c.splitBlock())(env);
    await settle();
    expect(pmDocFlatText(env.editor.state.doc)).toContain("brown \nfox");
    expect(env.highlighted()).not.toContain("\n");
  });

  it("a second edit inside the words before the first is written does not lose them", async () => {
    const env = commented(PARAGRAPHS);
    before("The", (c) => c.splitBlock())(env);
    before("fox", (c) => c.insertContent("big "))(env);
    await settle();
    expect(env.highlighted()).toBe("brown big fox");
  });

  it("Claude's suggestion that only part of its text could check is not stretched over a new paragraph", async () => {
    const long = `quick ${"very ".repeat(50)}brown`;
    const unchecked = { suggestedText: "NEW", textSnapshotTruncated: true };
    const file = `Start. The ${long} fox jumps\n`;
    for (const [extra, stretched] of [
      [{ ...unchecked, textSnapshot: long.slice(0, 200) }, false],
      [{ suggestedText: "NEW", textSnapshot: undefined }, false],
      [{ suggestedText: "NEW" }, true],
    ] as const) {
      const env = commented(file, { words: long, ...extra });
      before("brown", (c) => c.splitBlock())(env);
      await settle();
      expect(env.highlighted().includes("\n")).toBe(stretched);
      // The words whole, as when Enter is pressed before them, are followed.
      const other = commented(file, { words: long, ...extra });
      before("The", (c) => c.splitBlock())(other);
      await settle();
      expect(other.highlighted()).toBe(long);
    }
  });

  it("one update moves every comment in the block", async () => {
    const env = commented(PARAGRAPHS);
    for (let i = 0; i < 20; i++) env.map.set(`x${i}`, { ...env.seeded, id: `x${i}` });
    let updates = 0;
    env.map.observe(() => updates++);
    before("The", (c) => c.splitBlock())(env);
    await settle();
    expect(updates).toBe(1);
  });

  it("any run of edits, undone, leaves every comment on its own words", async () => {
    const file = `## Head one two\n\n${SENTENCE}\n\n- alpha beta\n- delta fox 😀 zeta\n\n> quoted words\n\nA fox b fox c fox.\n`;
    const commentsOn = ["one", WORDS, `${SENTENCE}\n`, "delta fox", "quoted words", "b fox c"];
    const acts: ((c: ChainedCommands) => ChainedCommands)[] = [
      (c) => c.splitBlock(),
      (c) => c.setHardBreak(),
      (c) => c.toggleHeading({ level: 2 }),
      (c) => c.toggleBulletList(),
      (c) => c.toggleBlockquote(),
      (c) => c.joinBackward(),
      (c) => c.insertContent("zq"),
      (c) => c.insertContent("<p>one</p><p>two</p>"),
    ];
    for (let seed = 1; seed <= 15; seed++) {
      let n = seed * 7919;
      const random = (below: number) => {
        n = (n * 1_664_525 + 1_013_904_223) >>> 0;
        return Math.floor((n / 2 ** 32) * below);
      };
      const env = commented(file);
      const { editor, ydoc, map } = env;
      const flat = () => pmDocFlatText(editor.state.doc);
      const start = flat();
      commentsOn.forEach((words, i) => {
        const from = start.indexOf(words);
        const range = { from: off(from), to: off(from + words.length) };
        const relRange = anchorFlatRange(ydoc, range.from, range.to);
        const snapshot = i % 2 ? words : undefined;
        map.set(words, { ...env.seeded, id: words, range, relRange, textSnapshot: snapshot });
      });
      const read = (words: string) => {
        const { relRange: rel, status } = map.get(words) as Annotation;
        const at = rel && relRangeToPmPositions(ydoc, editor.state.doc, rel);
        if (!at) return status;
        const from = pmPosToFlatOffset(editor.state.doc, at.from);
        return `${status} ${from} ${flat().slice(from, pmPosToFlatOffset(editor.state.doc, at.to))}`;
      };
      const wanted = commentsOn.map(read);
      let edits = 0;
      for (let i = 0; i < 5; i++) {
        const at = flatOffsetToPmPos(editor.state.doc, off(random(flat().length)));
        await alone(env, () =>
          acts[random(acts.length)](editor.chain().setTextSelection(at)).run(),
        );
        edits++;
      }
      while (env.undoManager.undoStack.length > 0 && edits-- > -5) await step(env, "undo");
      expect(flat(), `seed ${seed}`).toBe(start);
      expect(commentsOn.map(read), `seed ${seed}`).toEqual(wanted);
    }
  });

  it("the server reads the same words, and only the place of the record changed", async () => {
    const env = commented(PARAGRAPHS);
    before("The", (c) => c.splitBlock())(env);
    await settle();
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(env.ydoc));
    const { range } = refreshRange(env.get(), other).annotation;
    expect(extractText(other).slice(range.from, range.to)).toBe(WORDS);
    const { range: _r, relRange: _rel, ...rest } = env.get();
    const { range: _r0, relRange: _rel0, ...seeded } = env.seeded;
    expect(rest).toEqual(seeded);
  });

  it("a record whose anchor the edit left alone is not written", async () => {
    const env = commented(PARAGRAPHS);
    let writes = 0;
    env.map.observe(() => writes++);
    before("jumps", (c) => c.splitBlock())(env);
    before("Last", (c) => c.splitBlock())(env);
    await settle();
    expect(writes).toBe(0);
  });

  it("a resolved record is left as it was", async () => {
    const env = commented(PARAGRAPHS);
    const resolved = { ...env.seeded, status: "accepted" as const };
    env.map.set("c1", resolved);
    before("The", (c) => c.splitBlock())(env);
    await settle();
    expect(env.get()).toEqual(resolved);
  });
});
