// @vitest-environment happy-dom

import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { editorCollaboration } from "../../src/client/editor/extensions/collaboration";
import {
  HeadingCollapseExtension,
  headingCollapseKey,
} from "../../src/client/editor/extensions/heading-collapse";
import { TextUndoManager, undoHistoryOf } from "../../src/client/editor/text-undo-manager";
import { bumpContentGeneration } from "../../src/server/documents/content-generation";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { withReload } from "../../src/shared/origins";
import { posOfWord } from "../helpers/pos-of-word";
import { mulberry32 } from "../helpers/prng";
import { SRC_FILES } from "../helpers/src-tree";

/**
 * Undo gives back exactly the document, and the cursor, there was before the
 * step. Checked on the real editor binding, with the shortest known case and
 * with random editing sessions: the fault needs an undone deletion to be edited
 * again, which nobody would think to write down as a case.
 *
 * `UNDO_FUZZ_RUNS=2000 npx vitest run tests/client/text-undo-manager.test.ts --testTimeout=600000`
 * runs more sessions. With `UNDO_FUZZ_STOCK=1` they run on Yjs's own manager,
 * which fails about one in ten (2026-12-30).
 */

const RUNS = Number(process.env.UNDO_FUZZ_RUNS ?? 30);
const STOCK = process.env.UNDO_FUZZ_STOCK === "1";

const live: { editor: Editor; ydoc: Y.Doc }[] = [];
const closeAll = () => {
  for (const { editor, ydoc } of live.splice(0)) {
    editor.destroy();
    ydoc.destroy();
  }
  document.body.innerHTML = "";
};
afterEach(closeAll);

/**
 * An editor on a document another client wrote, as the server does. The ids are
 * set, not left random: they order concurrent inserts, and a run must repeat.
 */
function open(markdown: string, ids = { server: 1, editor: 2 }, stock = STOCK) {
  const server = new Y.Doc();
  server.clientID = ids.server;
  loadMarkdown(server, markdown);
  const ydoc = new Y.Doc();
  ydoc.clientID = ids.editor;
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
  const editor = show(ydoc, stock);
  const { undoManager: um } = yUndoPluginKey.getState(editor.state) as {
    undoManager: Y.UndoManager;
  };
  return { server, ydoc, editor, um };
}

/** An editor on `ydoc`, with the focus in it. */
function show(ydoc: Y.Doc, stock = STOCK) {
  const element = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element,
    extensions: [
      ...buildSchemaExtensions(),
      HeadingCollapseExtension,
      stock ? Collaboration.configure({ document: ydoc }) : editorCollaboration(ydoc),
    ],
  });
  live.push({ editor, ydoc });
  editor.view.focus();
  return editor;
}

const blocks = (editor: Editor) => {
  const out: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isTextblock) out.push(node.textContent);
    return !node.isTextblock;
  });
  return out;
};
/** The document, without the marks on a line break: Yjs cannot store those. */
const snapshot = (editor: Editor) =>
  JSON.stringify(editor.getJSON(), (_key, value) =>
    value?.type === "hardBreak" ? { type: value.type } : value,
  );
const cursor = ({ state }: Editor) => state.selection.head;
const selected = ({ state }: Editor) =>
  state.doc.textBetween(state.selection.from, state.selection.to);
/** Every step undone. Bounded, so a manager that never runs out fails here. */
function undoAll(editor: Editor, um: Y.UndoManager) {
  for (let i = 0; um.undoStack.length > 0; i++) {
    if (i > 500) throw new Error("undo never ran out");
    editor.commands.undo();
  }
}

const at = (editor: Editor, word: string) => posOfWord(editor.state.doc, word);

/** The same session for the same seed. */
function random(seed: number) {
  const next = mulberry32(seed);
  return { next, below: (n: number) => Math.floor(next() * n) };
}
type Random = ReturnType<typeof random>;

/** A random cursor place in a text block; `start` for the block's beginning. */
function randomPlace(editor: Editor, r: Random, start = false): number {
  const places: number[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    for (let i = 0; i <= (start ? 0 : node.content.size); i++) places.push(pos + 1 + i);
    return false;
  });
  return places[r.below(places.length)];
}

function selectSome(editor: Editor, r: Random) {
  const [from, to] = [randomPlace(editor, r), randomPlace(editor, r)].sort((a, b) => a - b);
  editor.commands.setTextSelection({ from, to });
}

type Action = [
  name: string,
  weight: number,
  place: "in" | "start" | "range",
  run: (e: Editor, r: Random) => void,
];
const ACTIONS: Action[] = [
  ["enter", 5, "in", (e) => e.commands.keyboardShortcut("Enter")],
  ["join", 4, "start", (e) => e.commands.keyboardShortcut("Backspace")],
  ["type", 4, "in", (e, r) => e.view.dispatch(e.state.tr.insertText("xyzw".slice(r.below(4))))],
  ["delete", 2, "range", (e) => e.commands.deleteSelection()],
  ["bold", 1, "range", (e) => e.commands.toggleBold()],
  ["heading", 1, "in", (e) => e.commands.toggleHeading({ level: 2 })],
  ["bullets", 1, "in", (e) => e.commands.toggleBulletList()],
  ["quote", 1, "in", (e) => e.commands.toggleBlockquote()],
  ["code", 1, "in", (e) => e.commands.toggleCodeBlock()],
  ["break", 1, "in", (e) => e.commands.setHardBreak()],
  [
    "paste",
    1,
    "in",
    (e) => e.commands.insertContent("<p>Pasted a.</p><ul><li>Pasted b.</li></ul>"),
  ],
];
const BAG = ACTIONS.flatMap((action) => Array<Action>(action[1]).fill(action));

/** One random edit. The cursor is placed first, as its own change, like a click. */
function randomEdit(editor: Editor, r: Random, bag = BAG): { name: string; cursor: number } {
  const [name, , place, run] = bag[r.below(bag.length)];
  if (place === "range") selectSome(editor, r);
  else editor.commands.setTextSelection(randomPlace(editor, r, place === "start"));
  const from = cursor(editor);
  run(editor, r);
  return { name, cursor: from };
}

const idsFor = (seed: number) => (seed % 2 ? { server: 1, editor: 2 } : { server: 2, editor: 1 });

/**
 * A random session of edits, undos, and redos, then undo to the start. Returns
 * the first undo or redo that did not give back what was there, if any. Each of
 * the `laps` redoes everything after that, and undoes it again.
 */
function walk(
  r: Random,
  session: {
    now: () => string;
    edit: () => { name: string; changed: boolean };
    go: (type: "undo" | "redo") => void;
  },
  laps = 0,
): string | null {
  const past: string[] = [];
  const future: string[] = [];
  const log: string[] = [];
  const go = (type: "undo" | "redo") => {
    const [from, to] = type === "undo" ? [past, future] : [future, past];
    const want = from.pop();
    to.push(session.now());
    session.go(type);
    log.push(type);
    const got = session.now();
    return got === want ? null : `${log.join(" ")}\n  got  ${got}\n  want ${want}`;
  };
  let fault: string | null = null;
  for (let i = 5 + r.below(35); i > 0 && !fault; i--) {
    const pick = r.next();
    if (pick < 0.28 && past.length > 0) fault = go("undo");
    else if (pick < 0.38 && future.length > 0) fault = go("redo");
    else {
      const before = session.now();
      const { name, changed } = session.edit();
      log.push(name);
      if (!changed) continue;
      past.push(before);
      future.length = 0;
    }
  }
  while (!fault && past.length > 0) fault = go("undo");
  for (let lap = 0; lap < laps; lap++) {
    while (!fault && future.length > 0) fault = go("redo");
    while (!fault && past.length > 0) fault = go("undo");
  }
  return fault;
}

const DOCS = {
  "one paragraph": "One two three four five.",
  "a mixed document":
    "# Title here\n\nPara one **two** three.\n\n- item one\n- item two\n\n> quoted words here\n\n| a b | c d |\n| --- | --- |\n| e f | g h |\n\nLast words end.",
};
const MIXED = DOCS["a mixed document"];

const stockManager = (fragment: Y.XmlFragment) =>
  new Y.UndoManager(fragment, { trackedOrigins: new Set([ySyncPluginKey]) });
const ourManager = (fragment: Y.XmlFragment) => new TextUndoManager(fragment);

function syncDocs(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
}

/** Plain Yjs, no editor: the user's document with its undo manager, and another client's. */
function twoClients(plant: (f: Y.XmlFragment) => void, ids = { server: 1, editor: 2 }) {
  const [mine, theirs] = [new Y.Doc(), new Y.Doc()];
  mine.clientID = ids.editor;
  theirs.clientID = ids.server;
  const [fragment, server] = [mine, theirs].map((d) => d.getXmlFragment("default"));
  const sync = () => syncDocs(mine, theirs);
  plant(server);
  sync();
  const um = (STOCK ? stockManager : ourManager)(fragment);
  const edit = (change: () => void) => {
    um.stopCapturing();
    mine.transact(change, ySyncPluginKey);
  };
  return { fragment, um, edit, server, sync };
}

/** `<name>`, holding a text node when `text` is given. */
function element(name: string, text?: string): Y.XmlElement {
  const el = new Y.XmlElement(name);
  if (text !== undefined) {
    const node = new Y.XmlText();
    el.insert(0, [node]);
    node.insert(0, text);
  }
  return el;
}

const plant = (f: Y.XmlFragment) =>
  f.insert(0, [element("p", "one two"), element("q"), element("p", "three")]);

const dump = (node: Y.XmlFragment | Y.XmlText): string =>
  node instanceof Y.XmlText
    ? JSON.stringify(node.toDelta())
    : node instanceof Y.XmlElement
      ? `<${node.nodeName} ${JSON.stringify(Object.entries(node.getAttributes()).sort())}>${node.toArray().map((c) => dump(c as Y.XmlElement))}</>`
      : node
          .toArray()
          .map((c) => dump(c as Y.XmlElement))
          .join("\n");

const elementsIn = (root: Y.XmlFragment) =>
  [...root.createTreeWalker((node) => node instanceof Y.XmlElement)] as Y.XmlElement[];
const textsIn = (root: Y.XmlFragment) =>
  [...root.createTreeWalker((node) => node instanceof Y.XmlText)] as unknown as Y.XmlText[];

/** One random change anywhere under `root`; returns its name. */
function randomChange(root: Y.XmlFragment, r: Random): string {
  const elements = elementsIn(root);
  const texts = textsIn(root);
  const pick = r.next();
  const parents = [root, ...elements.filter((e) => !(e.get(0) instanceof Y.XmlText))];
  const parent = parents[r.below(parents.length)];
  if (pick < 0.15 || texts.length === 0) {
    const block = r.next() < 0.3 ? element("q") : element("p", "new");
    parent.insert(r.below(parent.length + 1), [block]);
    return "block";
  }
  if (pick < 0.3 && parent.length > 0) {
    const i = r.below(parent.length);
    parent.delete(i, 1 + r.below(parent.length - i));
    return "remove";
  }
  if (pick < 0.45) {
    const el = elements[r.below(elements.length)];
    if (r.next() < 0.7) el.setAttribute("k", String(r.below(9)));
    else el.removeAttribute("k");
    return "attribute";
  }
  const text = texts[r.below(texts.length)];
  const i = r.below(text.length + 1);
  if (pick < 0.7 || i === text.length) text.insert(i, "abcdefgh".slice(r.below(7)));
  else if (pick < 0.9) text.delete(i, 1 + r.below(text.length - i));
  else text.format(i, 1 + r.below(text.length - i), { bold: r.next() < 0.5 ? true : null });
  return "text";
}

/** A plain Y.Text with one undo step per change. */
function plainText(make: (fragment: Y.XmlFragment) => Y.UndoManager) {
  const ydoc = new Y.Doc();
  const fragment = ydoc.getXmlFragment("default");
  const text = new Y.XmlText();
  fragment.insert(0, [text]);
  const um = make(fragment);
  const edit = (change: () => void) => {
    um.stopCapturing();
    ydoc.transact(change, ySyncPluginKey);
  };
  return { text, um, edit };
}

/** Type, delete it all, undo, type inside what came back, then undo all of it. */
function editWhatAnUndoBroughtBack(make: Parameters<typeof plainText>[0]) {
  const { text, um, edit } = plainText(make);
  edit(() => text.insert(0, "abcdef"));
  edit(() => text.delete(0, 6));
  um.undo();
  edit(() => text.insert(3, "Z"));
  um.undo();
  expect(text.toString()).toBe("abcdef");
  um.undo();
  return text.toString();
}

describe("the faults in the libraries", () => {
  it("Yjs still leaves text behind: when this fails, look at text-undo-manager.ts again", () => {
    expect(editWhatAnUndoBroughtBack(stockManager)).toBe("def");
  });

  it("the editor's undo manager does not", () => {
    expect(editWhatAnUndoBroughtBack(ourManager)).toBe("");
  });

  it("y-tiptap still misplaces the cursor: when this fails, look at aimCursor again", () => {
    const cursorAfterUndo = (stock: boolean) => {
      const { editor, um } = open("One two three.\n\nBelow.", undefined, stock);
      editor.commands.setTextSelection(at(editor, "two"));
      editor.commands.insertContent("zq");
      um.stopCapturing();
      editor.commands.setTextSelection(at(editor, "Below"));
      editor.commands.undo();
      return cursor(editor) - at(editor, "two");
    };
    expect(cursorAfterUndo(false)).toBe(0);
    expect(cursorAfterUndo(true)).not.toBe(0);
  });
});

describe("undo gives back what was there", () => {
  it("the shortest case that left a paragraph behind", () => {
    const { editor, um } = open("One two three four five.");
    const step = (run: () => void) => {
      um.stopCapturing();
      run();
    };
    step(() => editor.chain().setTextSelection(at(editor, "three")).splitBlock().run());
    step(() => editor.commands.insertContent("zq"));
    step(() => editor.chain().setTextSelection(at(editor, "zq")).joinBackward().run());
    expect(blocks(editor)).toEqual(["One two zqthree four five."]);
    editor.commands.undo();
    editor.commands.undo();
    step(() => editor.chain().setTextSelection(at(editor, "five")).splitBlock().run());
    expect(blocks(editor)).toEqual(["One two ", "three four ", "five."]);
    undoAll(editor, um);
    expect(blocks(editor)).toEqual(["One two three four five."]);
  });

  it("the cursor, each time, and again on redo", () => {
    const { editor, um } = open("Above.\n\nOne two three.\n\nBelow.");
    const middle = at(editor, "two");
    editor.commands.setTextSelection(middle);
    editor.commands.splitBlock();
    const split = cursor(editor);
    um.stopCapturing();
    editor.commands.setTextSelection(at(editor, "Below"));
    editor.commands.insertContent("zq");
    editor.commands.undo();
    expect(cursor(editor)).toBe(at(editor, "Below"));
    editor.commands.undo();
    expect(cursor(editor)).toBe(middle);
    // Nothing is left over for the next change to move the cursor with.
    editor.commands.setTextSelection(1);
    editor.commands.redo();
    expect(cursor(editor)).not.toBe(split);
    editor.commands.undo();
    expect(cursor(editor)).toBe(1);
  });

  it("a cursor after deleted words, not the words selected for the next key to replace", () => {
    const { editor, um } = open("One two three.\n\nBelow.");
    editor.commands.setTextSelection({ from: at(editor, "two"), to: at(editor, " three") });
    editor.commands.deleteSelection();
    um.stopCapturing();
    editor.commands.setTextSelection(at(editor, "Below"));
    editor.commands.undo();
    expect(blocks(editor)).toEqual(["One two three.", "Below."]);
    expect(cursor(editor)).toBe(at(editor, " three"));
    expect(selected(editor)).toBe("");
  });

  it("the selection itself when it has not moved since", () => {
    const { editor } = open("One two three.");
    editor.commands.setTextSelection({ from: at(editor, "two"), to: at(editor, " three") });
    editor.commands.toggleBold();
    editor.commands.undo();
    expect(selected(editor)).toBe("two");
  });

  it("the cursor in front of the text an Enter had pushed down", () => {
    const { editor } = open("- item one\n- item two");
    const start = at(editor, "item one");
    editor.commands.setTextSelection(start);
    editor.commands.keyboardShortcut("Enter");
    editor.commands.undo();
    expect(cursor(editor)).toBe(start);
  });

  it("no cursor move while the user is writing somewhere else", () => {
    const { editor, um } = open("One two three.\n\nBelow.");
    editor.commands.setTextSelection(at(editor, "two"));
    editor.commands.insertContent("zq");
    um.stopCapturing();
    editor.commands.setTextSelection({ from: at(editor, "Below"), to: at(editor, ".") + 9 });
    const words = selected(editor);
    expect(words).not.toBe("");
    document.body.appendChild(document.createElement("input")).focus();
    editor.commands.undo();
    expect(blocks(editor)[0]).toBe("One two three.");
    expect(selected(editor)).toBe(words);
  });

  it("no cursor move when another client removed the paragraph it was in", () => {
    const { editor, um, server, ydoc } = open("First.\n\nSecond.\n\nThird.");
    editor.commands.setTextSelection(at(editor, "Second"));
    um.stopCapturing();
    // The step changes another paragraph too, so there is still something to undo.
    const second = at(editor, "Second");
    editor.view.dispatch(
      editor.state.tr.insertText("zq", at(editor, "Third")).delete(second, second + 1),
    );
    editor.commands.setTextSelection(at(editor, "irst"));
    server.getXmlFragment("default").delete(1, 1);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
    editor.commands.undo();
    expect(blocks(editor)).toEqual(["First.", "Third."]);
    expect(cursor(editor)).toBe(at(editor, "irst"));
  });

  it("a cursor the user can see: the folded section it is in opens", () => {
    const { editor, um } = open("# One\n\nInside.\n\n# Two\n\nOutside.");
    editor.commands.setTextSelection(at(editor, "Inside"));
    editor.commands.insertContent("zq");
    um.stopCapturing();
    const fold = () => headingCollapseKey.getState(editor.state);
    const hash = fold()?.headings[0].hash as string;
    editor.commands.setTextSelection(at(editor, "Outside"));
    editor.view.dispatch(editor.state.tr.setMeta(headingCollapseKey, { type: "toggle", hash }));
    expect(fold()?.collapsed.has(hash)).toBe(true);
    editor.commands.undo();
    expect(cursor(editor)).toBe(at(editor, "Inside"));
    expect(fold()?.collapsed.has(hash)).toBe(false);
  });

  /** `editor` with the sections named folded, and the cursor put in front of `word`. */
  function folded(editor: Editor, sections: string[], word: string) {
    const { headings } = headingCollapseKey.getState(editor.state) ?? { headings: [] };
    const textOf = (pos: number) => editor.state.doc.nodeAt(pos)?.textContent ?? "";
    for (const { hash } of headings.filter((h) => sections.includes(textOf(h.pos)))) {
      editor.view.dispatch(editor.state.tr.setMeta(headingCollapseKey, { type: "toggle", hash }));
    }
    editor.commands.setTextSelection(at(editor, word));
  }
  const shut = (editor: Editor) => {
    const fold = headingCollapseKey.getState(editor.state);
    return (fold?.headings ?? [])
      .filter((h) => fold?.collapsed.has(h.hash))
      .map((h) => editor.state.doc.nodeAt(h.pos)?.textContent);
  };

  it("also from a cursor that another folded section hid, which stays shut", () => {
    const { editor } = open("# One\n\nInside.\n\n# Two\n\nOther.");
    editor.commands.setTextSelection(at(editor, "Inside"));
    editor.commands.insertContent("zq");
    folded(editor, ["One", "Two"], "Other");
    editor.commands.undo();
    expect(cursor(editor)).toBe(at(editor, "Inside"));
    expect(shut(editor)).toEqual(["Two"]);
  });

  it("and with it the section around both, which would still hide it", () => {
    const { editor } = open("# All\n\n## One\n\nInside.\n\n## Two\n\nOther.");
    editor.commands.setTextSelection(at(editor, "Inside"));
    editor.commands.insertContent("zq");
    folded(editor, ["All", "One", "Two"], "Other");
    editor.commands.undo();
    expect(cursor(editor)).toBe(at(editor, "Inside"));
    expect(shut(editor)).toEqual(["Two"]);
  });

  it("but no section the cursor stays in, not even when its heading changes too", () => {
    const { editor } = open("# Foo one\n\nFoo two.\n\n# Last");
    editor.commands.setTextSelection(at(editor, "two"));
    const places = [at(editor, "Foo two"), at(editor, "Foo one")];
    const { tr } = editor.state;
    for (const from of places) tr.insertText("Bar", from, from + 3);
    editor.view.dispatch(tr);
    folded(editor, ["Bar one"], "two");
    editor.commands.undo();
    expect(blocks(editor)).toEqual(["Foo one", "Foo two.", "Last"]);
    expect(cursor(editor)).toBe(at(editor, "two"));
    expect(shut(editor)).toEqual(["Foo one"]);
  });

  it("and not the section whose place the undo gave to the cursor's own", () => {
    const { editor } = open("# One\n\nInside.\n\n# Two\n\nOther.");
    editor.commands.setTextSelection(at(editor, "Other"));
    const [heading, text] = editor.state.doc.children;
    const { tr } = editor.state;
    tr.insert(tr.doc.content.size, [heading, text]).delete(0, heading.nodeSize + text.nodeSize);
    editor.view.dispatch(tr);
    expect(blocks(editor)).toEqual(["Two", "Other.", "One", "Inside."]);
    folded(editor, ["One", "Two"], "Inside");
    editor.commands.undo();
    expect(blocks(editor)).toEqual(["One", "Inside.", "Two", "Other."]);
    expect(cursor(editor)).toBe(at(editor, "Other"));
    expect(shut(editor)).toEqual(["One"]);
  });

  it("but keeps what the AI wrote in a paragraph the undo takes away", () => {
    const { editor, server, ydoc } = open("One two three.");
    editor.chain().setTextSelection(at(editor, "three")).splitBlock().run();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(ydoc));
    const [, second] = textsIn(server.getXmlFragment("default"));
    second.insert(second.length, " CLAUDE");
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
    editor.commands.undo();
    expect(blocks(editor)).toEqual(["One two three.", " CLAUDE"]);
  });

  it("after a listener throws, the next undo still runs", () => {
    const { text, um, edit } = plainText(ourManager);
    edit(() => text.insert(0, "one"));
    edit(() => text.insert(3, "two"));
    const fail = () => {
      text.unobserve(fail);
      throw new Error("a listener failed");
    };
    text.observe(fail);
    expect(() => um.undo()).toThrow("a listener failed");
    um.undo();
    expect(text.toString()).toBe("");
  });

  it("an undo whose paragraph another client deleted does nothing, and does not throw", () => {
    const { fragment, um, edit, server, sync } = twoClients((f) => {
      f.insert(0, [element("p", "one"), element("p", "two")]);
    });
    const text = (i: number) => (fragment.get(i) as Y.XmlElement).get(0) as Y.XmlText;
    edit(() => {
      text(0).delete(0, 1);
      text(1).delete(0, 1);
    });
    edit(() => fragment.delete(0, 1));
    um.undo();
    edit(() => text(0).insert(0, "x"));
    um.undo();
    // Clears the redo steps, so nothing holds on to the paragraph's copy.
    edit(() => text(1).insert(0, "y"));
    um.undo();
    sync();
    server.delete(0, 1);
    sync();
    um.undo();
    expect(fragment.toString()).toBe("<p>two</p>");
  });

  it("the cursor of an earlier step, when an undo in between changed nothing", () => {
    const { editor, um, server, ydoc } = open("Two words.\n\nThree.\n\nOne.");
    const one = at(editor, "One");
    editor.view.dispatch(editor.state.tr.delete(one, one + 1));
    um.stopCapturing();
    editor.view.dispatch(
      editor.state.tr.delete(one - 1, one + 4).insertText("zq", at(editor, "words")),
    );
    editor.commands.setTextSelection(at(editor, "hree"));
    editor.commands.undo();
    expect(blocks(editor)).toEqual(["Two words.", "Three.", "ne."]);
    // Another client deletes the paragraph the next step changed.
    Y.applyUpdate(server, Y.encodeStateAsUpdate(ydoc));
    server.getXmlFragment("default").delete(2, 1);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
    editor.commands.setTextSelection(at(editor, "wo words"));
    editor.commands.undo();
    expect([um.undoStack.length, um.redoStack.length]).toEqual([0, 1]);
    editor.commands.redo();
    expect(blocks(editor)).toEqual(["Two zqwords.", "Three."]);
    expect(cursor(editor)).toBe(at(editor, "hree"));
  });

  it("neighbours in order when their parent was copied too", () => {
    const { fragment, um, edit } = twoClients((f) => f.insert(0, [element("q")]));
    const quote = () => fragment.get(0) as Y.XmlElement;
    edit(() => quote().insert(0, [element("a"), element("b")]));
    edit(() => quote().delete(0, 1));
    um.undo();
    edit(() => quote().insert(1, [element("x")]));
    edit(() => quote().delete(2, 1));
    edit(() => fragment.delete(0, 1));
    um.undo();
    um.undo();
    expect(fragment.toString()).toBe("<q><a></a><x></x><b></b></q>");
  });

  it("an attribute whose later value was undone, and nothing else with it", () => {
    const { fragment, um, edit } = twoClients((f) => f.insert(0, [element("p", "text")]));
    const p = fragment.get(0) as Y.XmlElement;
    const text = p.get(0) as Y.XmlText;
    edit(() => text.insert(0, "early "));
    edit(() => p.setAttribute("k", "1"));
    edit(() => p.removeAttribute("k"));
    edit(() => p.setAttribute("k", "2"));
    um.undo();
    edit(() => text.insert(0, "x"));
    um.undo();
    um.undo();
    expect(fragment.toString()).toBe('<p k="1">early text</p>');
  });

  it("an attribute of a paragraph that was itself brought back, for every client", () => {
    const { fragment, um, edit, server, sync } = twoClients((f) => f.insert(0, [element("p")]));
    const p = () => fragment.get(0) as Y.XmlElement;
    edit(() => p().setAttribute("k", "1"));
    edit(() => p().setAttribute("k", "2"));
    edit(() => fragment.delete(0, 1));
    um.undo();
    um.undo();
    sync();
    expect([fragment, server].map(String)).toEqual(['<p k="1"></p>', '<p k="1"></p>']);
  });

  it("an attribute another client has set since, left as they set it", () => {
    const { fragment, um, edit, server, sync } = twoClients((f) => f.insert(0, [element("p")]));
    const p = fragment.get(0) as Y.XmlElement;
    edit(() => p.setAttribute("k", "1"));
    edit(() => p.setAttribute("k", "2"));
    sync();
    (server.get(0) as Y.XmlElement).setAttribute("k", "theirs");
    sync();
    um.undo();
    expect(p.getAttribute("k")).toBe("theirs");
  });

  it("a first block, after what another client put in front of the next one", () => {
    const { fragment, um, edit, server, sync } = twoClients(
      (f) => {
        const quote = element("q");
        f.insert(0, [quote]);
        quote.insert(0, [element("a"), element("b")]);
      },
      { server: 2, editor: 1 },
    );
    edit(() => (fragment.get(0) as Y.XmlElement).delete(0, 1));
    edit(() => fragment.delete(0, 1));
    um.undo();
    sync();
    (server.get(0) as Y.XmlElement).insert(0, [element("theirs")]);
    sync();
    um.undo();
    expect(fragment.toString()).toBe("<q><theirs></theirs><a></a><b></b></q>");
  });

  it("only the text: not other data written along with it, nor a change kept out of history", () => {
    const { fragment, um, edit } = twoClients(plant);
    const other = (fragment.doc as Y.Doc).getMap("other");
    const start = dump(fragment);
    edit(() => {
      fragment.insert(0, [element("p", "new")]);
      other.set("a", 1);
    });
    um.undo();
    expect(dump(fragment)).toBe(start);
    expect(other.toJSON()).toEqual({ a: 1 });

    const { editor } = open("One.");
    editor.view.dispatch(editor.state.tr.insertText("zq", 1).setMeta("addToHistory", false));
    editor.commands.undo();
    expect(blocks(editor)).toEqual(["zqOne."]);
  });

  it("random changes to nested blocks, text, marks, and attributes", () => {
    const faults: string[] = [];
    for (let seed = 1; seed <= RUNS * 10; seed++) {
      const r = random(seed * 7919);
      const { fragment, um, edit } = twoClients(plant, idsFor(seed));
      const fault = walk(r, {
        now: () => dump(fragment),
        edit: () => {
          let name = "";
          const steps = um.undoStack.length;
          edit(() => {
            name = randomChange(fragment, r);
          });
          return { name, changed: um.undoStack.length > steps };
        },
        go: (type) => um[type](),
      });
      if (fault) faults.push(`seed ${seed}: ${fault}`);
    }
    expect(faults).toEqual([]);
  });

  it("random changes while another client changes and deletes the same blocks", () => {
    for (let seed = 1; seed <= RUNS * 10; seed++) {
      const r = random(seed * 104729);
      const { fragment, um, edit, server, sync } = twoClients(plant, idsFor(seed));
      const log: string[] = [];
      try {
        for (let i = 5 + r.below(40); i > 0; i--) {
          const pick = r.next();
          if (pick < 0.2) um.undo();
          else if (pick < 0.3) um.redo();
          else if (pick < 0.5) {
            if (r.next() < 0.6) sync();
            log.push(`their ${randomChange(server, r)}`);
            if (r.next() < 0.6) sync();
          } else edit(() => log.push(randomChange(fragment, r)));
        }
        for (let i = 0; um.undoStack.length > 0 && i < 500; i++) um.undo();
      } catch (error) {
        throw new Error(`seed ${seed}: ${log.join(" ")}`, { cause: error });
      }
      sync();
      expect(dump(fragment), `seed ${seed}`).toBe(dump(server));
    }
  });

  it.each([
    ...Object.entries(DOCS).map(([name, markdown]) => [name, markdown, false] as const),
    ["a mixed document, in a new editor for every step", MIXED, true] as const,
  ])("random editing in %s, one step at a time", (_name, markdown, swaps) => {
    const faults: string[] = [];
    let moves = 0;
    let strayCursors = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = random(seed * 7919);
      const opened = open(markdown, idsFor(seed));
      const { ydoc, um } = opened;
      let { editor } = opened;
      // Where the cursor was for each step that can be undone, and redone.
      const past: number[] = [];
      const future: number[] = [];
      const fault = walk(r, {
        now: () => snapshot(editor),
        edit: () => {
          const doc = snapshot(editor);
          um.stopCapturing();
          const { name, cursor } = randomEdit(editor, r);
          const changed = snapshot(editor) !== doc;
          if (changed) {
            past.push(cursor);
            future.length = 0;
          }
          return { name: `${name}@${cursor}`, changed };
        },
        go: (type) => {
          const [from, to] = type === "undo" ? [past, future] : [future, past];
          to.push(cursor(editor));
          if (swaps) {
            const place = cursor(editor);
            editor.destroy();
            editor = show(ydoc);
            editor.commands.setTextSelection(place);
          }
          editor.commands[type]();
          moves++;
          if (cursor(editor) !== from.pop()) strayCursors++;
        },
      });
      if (fault) faults.push(`seed ${seed}: ${fault}`);
      closeAll();
    }
    expect(faults).toEqual([]);
    // Mostly a deletion that ended inside a table: the cursor stays at its start.
    expect(strayCursors).toBeLessThan(moves / 100);
  });

  it("steps that merge several quick edits", () => {
    const faults: string[] = [];
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = random(seed * 104729);
      const { editor, um } = open(MIXED, idsFor(seed));
      const start = snapshot(editor);
      const log: string[] = [];
      for (let i = 10 + r.below(40); i > 0; i--) {
        const pick = r.next();
        if (pick < 0.15) editor.commands.undo();
        else if (pick < 0.2) editor.commands.redo();
        else {
          if (pick < 0.5) um.stopCapturing();
          log.push(randomEdit(editor, r).name);
        }
      }
      undoAll(editor, um);
      if (snapshot(editor) !== start) {
        faults.push(`seed ${seed}: ${log.join(" ")}\n  got  ${snapshot(editor)}`);
      }
      closeAll();
    }
    expect(faults).toEqual([]);
  });

  it("while another client writes in the same blocks", () => {
    const faults: string[] = [];
    const letters = (text: string) => [...text].sort().join("").trim();
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = random(seed * 15485863);
      const { editor, um, ydoc, server } = open(MIXED, idsFor(seed));
      const start = blocks(editor).join("");
      const sync = () => syncDocs(ydoc, server);
      const log: string[] = [];
      for (let i = 5 + r.below(30); i > 0; i--) {
        const pick = r.next();
        if (pick < 0.25) {
          sync();
          const texts = textsIn(server.getXmlFragment("default"));
          if (texts.length === 0) continue;
          const text = texts[r.below(texts.length)];
          text.insert(r.below(text.length + 1), "§");
          sync();
          log.push("theirs");
        } else if (pick < 0.5) editor.commands.undo();
        else if (pick < 0.6) editor.commands.redo();
        else {
          um.stopCapturing();
          log.push(randomEdit(editor, r).name);
        }
      }
      undoAll(editor, um);
      sync();
      // The user's letters are gone and the file's are all here, once. Not in
      // order: a block the user split and the other client wrote in stays split.
      if (letters(blocks(editor).join("").replaceAll("§", "")) !== letters(start)) {
        faults.push(`seed ${seed}: ${log.join(" ")}\n  got  ${blocks(editor)}`);
      }
      const [mine, theirs] = [ydoc, server].map((d) => d.getXmlFragment("default").toString());
      if (mine !== theirs) faults.push(`seed ${seed}: the two copies differ`);
      closeAll();
    }
    expect(faults).toEqual([]);
  });
});

describe("a new document, undone to nothing", () => {
  const key = (editor: Editor, name: string) => editor.commands.keyboardShortcut(name);
  const type = (editor: Editor, text: string) =>
    editor.view.dispatch(editor.state.tr.insertText(text));
  /** What a click does: a change to the editor alone. */
  const click = (editor: Editor) => editor.view.dispatch(editor.state.tr);
  const steps = (um: Y.UndoManager, ...runs: (() => void)[]) => {
    for (const run of runs) {
      um.stopCapturing();
      run();
    }
  };
  const inYjs = (ydoc: Y.Doc) => ydoc.getXmlFragment("default").toString();

  /** Undo everything, click, and redo everything, three times over. */
  function afterThreeRounds(stock: boolean) {
    const { editor, um, ydoc } = open("", undefined, stock);
    steps(
      um,
      () => type(editor, "One"),
      () => key(editor, "Enter"),
      () => type(editor, "Two"),
    );
    for (let round = 0; round < 3; round++) {
      undoAll(editor, um);
      expect(blocks(editor)).toEqual([""]);
      click(editor);
      while (um.redoStack.length > 0) editor.commands.redo();
    }
    return { shown: blocks(editor), stored: inYjs(ydoc) };
  }

  it("y-tiptap still leaves its own paragraph: when this fails, look at keepEmptyDocumentEmpty again", () => {
    expect(afterThreeRounds(true).shown).toEqual(["", "One", "Two"]);
  });

  it("comes back without an empty line in front", () => {
    const { shown, stored } = afterThreeRounds(false);
    expect(shown).toEqual(["One", "Two"]);
    expect(stored).toBe("<paragraph>One</paragraph><paragraph>Two</paragraph>");
  });

  it("also when a second window shows the same document", () => {
    const [mine, theirs] = [open(""), open("", { server: 1, editor: 3 })];
    const sync = () => syncDocs(mine.ydoc, theirs.ydoc);
    type(mine.editor, "One");
    sync();
    undoAll(mine.editor, mine.um);
    sync();
    click(theirs.editor);
    click(mine.editor);
    sync();
    mine.editor.commands.redo();
    sync();
    for (const { editor } of [mine, theirs]) expect(blocks(editor)).toEqual(["One"]);
  });

  it("an empty line the user made stays, each time", () => {
    const { editor, um } = open("");
    steps(
      um,
      () => type(editor, "A"),
      () => editor.view.dispatch(editor.state.tr.delete(1, 2)),
      () => key(editor, "Enter"),
      () => type(editor, "B"),
    );
    for (let i = 0; i < 4; i++) editor.commands.undo();
    click(editor);
    for (let i = 0; i < 4; i++) editor.commands.redo();
    expect(blocks(editor)).toEqual(["", "B"]);
  });

  it("so does the one the editor shows, once the user pressed Enter in it", () => {
    const { editor, um } = open("");
    type(editor, "One");
    undoAll(editor, um);
    click(editor);
    steps(
      um,
      () => key(editor, "Enter"),
      () => key(editor, "Enter"),
    );
    editor.commands.undo();
    expect(blocks(editor)).toEqual(["", ""]);
    editor.commands.redo();
    expect(blocks(editor)).toEqual(["", "", ""]);
  });

  it("and one the user typed in comes back with its words", () => {
    const { editor, um } = open("");
    type(editor, "One");
    undoAll(editor, um);
    click(editor);
    type(editor, "Two");
    editor.commands.undo();
    click(editor);
    editor.commands.redo();
    expect(blocks(editor)).toEqual(["Two"]);
  });

  it("and none appears with a later undo", () => {
    const { editor, um, ydoc, server } = open("");
    type(editor, "hello");
    undoAll(editor, um);
    click(editor);
    editor.commands.redo();
    syncDocs(ydoc, server);
    const [text] = textsIn(server.getXmlFragment("default"));
    text.insert(text.length, " CLAUDE");
    syncDocs(ydoc, server);
    editor.commands.undo();
    expect(blocks(editor)).toEqual([" CLAUDE"]);
  });

  it("random sessions that start empty, with clicks between undo and redo", () => {
    // Not bold: on a line break alone in its block, Yjs doesn't store it, and
    // y-tiptap then shows a paragraph for the heading that an undo leaves empty.
    const bag = BAG.filter(([name]) => name !== "bold");
    const faults: string[] = [];
    for (let seed = 1; seed <= RUNS * 4; seed++) {
      const r = random(seed * 32452843);
      const { editor, um } = open("", idsFor(seed));
      const maybeClick = () => r.next() < 0.5 && click(editor);
      const fault = walk(
        r,
        {
          now: () => snapshot(editor),
          edit: () => {
            um.stopCapturing();
            const before = um.undoStack.length;
            const all = r.next() < 0.15;
            if (all) editor.chain().selectAll().deleteSelection().run();
            const name = all ? "clear" : randomEdit(editor, r, bag).name;
            const changed = um.undoStack.length > before;
            maybeClick();
            return { name, changed };
          },
          go: (type) => {
            editor.commands[type]();
            maybeClick();
          },
        },
        2,
      );
      if (fault) faults.push(`seed ${seed}: ${fault}`);
      closeAll();
    }
    expect(faults).toEqual([]);
  });
});

describe("the whole content replaced by the server", () => {
  /**
   * A paragraph the user deletes, then a reload's content, then Ctrl+Z.
   * `marked`: as every reload is. `away`: while another tab is open.
   */
  function replaceThenUndo({ marked = true, away = false }) {
    const { server, ydoc, ...opened } = open("Old one.\n\nOld two.\n");
    let { editor } = opened;
    const { doc } = editor.state;
    editor.commands.deleteRange({ from: doc.child(0).nodeSize, to: doc.content.size });
    if (away) editor.destroy();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(ydoc));
    withReload(server, () => {
      if (marked) bumpContentGeneration(server);
      loadMarkdown(server, "New text.\n");
    });
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
    if (away) editor = show(ydoc);
    editor.commands.undo();
    return blocks(editor);
  }

  it("leaves nothing to undo", () => {
    expect(replaceThenUndo({})).toEqual(["New text."]);
  });

  it("leaves nothing to undo in a document that no editor showed then", () => {
    expect(replaceThenUndo({ away: true })).toEqual(["New text."]);
  });

  it.each([false, true])("would otherwise put old text into the new (away: %s)", (away) => {
    expect(replaceThenUndo({ marked: false, away })).not.toEqual(["New text."]);
  });
});

/** The editor is made anew on every tab switch, source view, and some settings. */
describe("the next editor of the same document", () => {
  const typed = () => {
    const opened = open("One two three.\n\nBelow.");
    const { editor, um } = opened;
    editor.commands.setTextSelection(at(editor, " three"));
    editor.commands.insertContent(" and a half");
    um.stopCapturing();
    return opened;
  };
  const BEFORE = ["One two three.", "Below."];
  const AFTER = ["One two and a half three.", "Below."];

  it("undoes and redoes what was typed in the one before, with the cursor", () => {
    const { editor, ydoc } = typed();
    editor.destroy();
    const second = show(ydoc);
    second.commands.undo();
    expect(blocks(second)).toEqual(BEFORE);
    expect(cursor(second)).toBe(at(second, " three"));
    second.destroy();
    const third = show(ydoc);
    third.commands.redo();
    expect(blocks(third)).toEqual(AFTER);
  });

  it("adds no step by showing the document, and keeps what can be redone", () => {
    const { editor, um, ydoc } = typed();
    editor.commands.setTextSelection(at(editor, "Below"));
    editor.commands.insertContent("zq");
    editor.commands.undo();
    editor.destroy();
    const next = show(ydoc);
    next.commands.setTextSelection(3);
    expect([um.undoStack.length, um.redoStack.length]).toEqual([1, 1]);
    expect(yUndoPluginKey.getState(next.state)).toMatchObject({
      hasUndoOps: true,
      hasRedoOps: true,
    });
  });

  it("leaves nothing of the editors before it behind", () => {
    const { editor, um, ydoc } = typed();
    const listeners = () =>
      [um, ydoc].flatMap((o) => [...o._observers].map(([name, all]) => `${name} ${all.size}`));
    const before = listeners();
    let last = editor;
    for (let i = 0; i < 5; i++) {
      last.destroy();
      last = show(ydoc);
    }
    expect(listeners()).toEqual(before);
    for (const { meta } of um.undoStack) {
      expect([...meta.keys()].filter((key) => typeof key === "object")).toEqual([]);
    }
  });

  it("is not needed for a plugin that comes and goes: that drops no step and no listener", () => {
    const { editor, um } = typed();
    const popped = vi.fn();
    um.on("stack-item-popped", popped);
    const key = new PluginKey("comesAndGoes");
    editor.registerPlugin(new Plugin({ key }));
    editor.unregisterPlugin(key);
    editor.commands.setTextSelection(at(editor, "Below"));
    editor.commands.undo();
    expect(blocks(editor)).toEqual(BEFORE);
    expect(cursor(editor)).toBe(at(editor, " three"));
    expect(popped).toHaveBeenCalledTimes(1);
    editor.commands.insertContent("zq");
    expect(um.undoStack).toHaveLength(1);
  });

  it("undoes nothing once the document became plain text, and what came after that", () => {
    const { editor, ydoc } = typed();
    const history = undoHistoryOf(ydoc);
    history.setPlainText(false);
    editor.destroy();
    const second = show(ydoc);
    history.setPlainText(true);
    second.commands.undo();
    expect(blocks(second)).toEqual(AFTER);
    second.commands.insertContent("zq");
    second.destroy();
    const third = show(ydoc);
    history.setPlainText(true);
    third.commands.undo();
    expect(blocks(third)).toEqual(AFTER);
    expect(history.undoStack).toHaveLength(0);
    expect(history.redoStack).toHaveLength(1);
  });
});

it("the redo key undoes nothing when there is nothing to redo, with Caps Lock on too", () => {
  const { editor } = open("One.");
  editor.commands.insertContent("zq");
  const typed = blocks(editor);
  const press = (init: KeyboardEventInit) =>
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { ctrlKey: true, bubbles: true, cancelable: true, ...init }),
    );
  const redo = { key: "z", shiftKey: true, keyCode: 90 };
  press(redo);
  expect(blocks(editor)).toEqual(typed);
  press({ key: "z", keyCode: 90 });
  expect(blocks(editor)).toEqual(["One."]);
  press(redo);
  expect(blocks(editor)).toEqual(typed);
});

it("nothing else in the client sets up Collaboration or an undo manager", () => {
  const using = (what: RegExp) =>
    [...SRC_FILES]
      .filter(([file, text]) => file.startsWith("src/client/") && what.test(text))
      .map(([file]) => file);
  expect(using(/extension-collaboration"|yUndoPlugin\(/)).toEqual([
    "src/client/editor/extensions/collaboration.ts",
  ]);
  // Only `undoHistoryOf`, so that no editor gets a history that ends with it.
  expect(using(/new (Y\.)?(Text)?UndoManager\(/)).toEqual([
    "src/client/editor/text-undo-manager.ts",
  ]);
});
