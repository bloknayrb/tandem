import { Editor, type JSONContent } from "@tiptap/core";
import { AllSelection, TextSelection } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { makeEditorProps } from "../../src/client/editor/editor-props";
import { FindReplaceExtension, replaceAll } from "../../src/client/editor/extensions/find-replace";
import {
  FrontmatterGuardExtension,
  frontmatterBlock,
  sourceText,
} from "../../src/client/editor/extensions/frontmatter-guard";
import { insertChatMarkdown } from "../../src/client/panels/chat-insert";
import { applySuggestion } from "../../src/client/panels/useAnnotationReview.svelte";
import type { Annotation } from "../../src/shared/types";
import { mulberry32 } from "../helpers/prng";

/**
 * An edit leaves front matter as front matter, or removes it whole
 * (frontmatter-guard.ts). Each case is something a person does in the editor;
 * the check is what the document holds after it.
 */

const FM = "---\ntitle: My Note\ntags: [a, b]\n---";
const editors: Editor[] = [];

afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const front = (text: string): JSONContent => ({
  type: "paragraph",
  attrs: { markdownRaw: true, markdownFrontmatter: true },
  content: [{ type: "text", text }],
});
const para = (text: string): JSONContent => ({
  type: "paragraph",
  content: text ? [{ type: "text", text }] : [],
});

function makeEditor(content: JSONContent[] = [front(FM), para("Body")]) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = new Editor({
    element,
    content: { type: "doc", content },
    extensions: [
      ...buildSchemaExtensions(),
      FindReplaceExtension,
      FrontmatterGuardExtension.configure({ getFormat: () => "md" }),
    ],
    editorProps: makeEditorProps(false, () => "md"),
  });
  editors.push(editor);
  return editor;
}

function select(editor: Editor, from: number, to = from) {
  const { doc, tr } = editor.state;
  editor.view.dispatch(tr.setSelection(TextSelection.between(doc.resolve(from), doc.resolve(to))));
}
const type = (editor: Editor, text: string) =>
  editor.view.dispatch(editor.state.tr.insertText(text));

function press(editor: Editor, key: string, mods: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods });
  editor.view.someProp("handleKeyDown", (f) => f(editor.view, event));
}

function paste(editor: Editor, text: string, html?: string) {
  const data = { "text/plain": text, "text/html": html ?? "" } as Record<string, string>;
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.assign(event, { clipboardData: { getData: (t: string) => data[t] ?? "", files: [] } });
  editor.view.dom.dispatchEvent(event);
}

/** The front matter (null when there is none that counts), then every other top-level block. */
function read(editor: Editor): [string | null, ...string[]] {
  const { doc } = editor.state;
  const block = frontmatterBlock(doc);
  const rest: string[] = [];
  doc.forEach((node, _pos, i) => {
    if (block && i === 0) return;
    expect(node.attrs.markdownFrontmatter ?? null).toBeNull();
    rest.push(`${node.type.name}:${node.isTextblock ? sourceText(node) : node.textContent}`);
  });
  return [block?.text ?? null, ...rest];
}

describe("typing at the edges", () => {
  it("text after the closing fence goes below, with the caret", () => {
    const editor = makeEditor();
    select(editor, 1 + FM.length);
    for (const c of "Hello") type(editor, c);
    expect(read(editor)).toEqual([FM, "paragraph:Hello", "paragraph:Body"]);
  });

  it("text before the opening fence goes below, with the caret", () => {
    const editor = makeEditor();
    select(editor, 1);
    for (const c of "Hi - ok") type(editor, c);
    expect(read(editor)).toEqual([FM, "paragraph:Hi - ok", "paragraph:Body"]);
  });

  it("a dash typed against either fence is not taken into it", () => {
    for (const at of [1, 1 + FM.length]) {
      const editor = makeEditor();
      select(editor, at);
      type(editor, "-");
      expect(read(editor)).toEqual([FM, "paragraph:-", "paragraph:Body"]);
    }
  });

  it("text typed against a fence's inner side becomes a line, with the caret", () => {
    const above = makeEditor();
    select(above, 1 + FM.length - 3);
    for (const c of "x: 1") type(above, c);
    expect(read(above)).toEqual([FM.replace("]\n---", "]\nx: 1\n---"), "paragraph:Body"]);
    const under = makeEditor();
    select(under, 4);
    for (const c of "x: 1") type(under, c);
    expect(read(under)).toEqual([FM.replace("---\nt", "---\nx: 1\nt"), "paragraph:Body"]);
  });

  it("typing inside a value is left alone", () => {
    const editor = makeEditor();
    select(editor, 1 + FM.indexOf("\ntags"));
    type(editor, "!");
    expect(read(editor)).toEqual([FM.replace("Note", "Note!"), "paragraph:Body"]);
  });
});

describe("Enter", () => {
  it("in the middle adds a line, and the caret is on it", () => {
    const editor = makeEditor();
    select(editor, 1 + FM.indexOf("\ntags"));
    press(editor, "Enter");
    type(editor, "x: 1");
    expect(read(editor)).toEqual([FM.replace("\ntags", "\nx: 1\ntags"), "paragraph:Body"]);
  });

  it("at the start and at the end opens a paragraph below", () => {
    for (const at of [1, 1 + FM.length]) {
      const editor = makeEditor();
      select(editor, at);
      press(editor, "Enter");
      type(editor, "New");
      const [fm, ...rest] = read(editor);
      expect(fm).toBe(FM);
      expect(rest).toContain("paragraph:New");
      expect(rest.at(-1)).toBe("paragraph:Body");
    }
  });
});

describe("shortcuts", () => {
  const key = (editor: Editor, text: string) => {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp("handleTextInput", (f) =>
      f(editor.view, from, to, text, () => editor.state.tr.insertText(text, from, to)),
    );
    if (!handled) type(editor, text);
  };

  it("a Markdown shortcut typed inside stays as typed, and still works in the body", () => {
    const editor = makeEditor();
    select(editor, 1 + FM.indexOf("\ntags"));
    for (const c of " *x*") key(editor, c);
    expect(read(editor)[0]).toBe(FM.replace("\ntags", " *x*\ntags"));
    select(editor, editor.state.doc.content.size - 1);
    for (const c of " *x*") key(editor, c);
    expect(read(editor)[1]).toBe("paragraph:Body x");
  });
});

describe("blocks and formatting", () => {
  it("a block put above it goes below", () => {
    const editor = makeEditor();
    const { schema, tr } = editor.state;
    editor.view.dispatch(tr.insert(0, schema.nodes.paragraph.create(null, schema.text("Up"))));
    expect(read(editor)).toEqual([FM, "paragraph:Up", "paragraph:Body"]);
  });

  it.each([
    ["heading", (e: Editor) => e.chain().toggleHeading({ level: 1 }).run()],
    ["bullet list", (e: Editor) => e.chain().toggleBulletList().run()],
    ["quote", (e: Editor) => e.chain().toggleBlockquote().run()],
    ["code block", (e: Editor) => e.chain().toggleCodeBlock().run()],
  ])("%s with the caret in it changes nothing", (_name, run) => {
    const editor = makeEditor();
    select(editor, 8);
    run(editor);
    expect(read(editor)).toEqual([FM, "paragraph:Body"]);
    expect(editor.state.selection.from).toBe(8);
  });

  it("heading, list and bold on the whole note change the body only", () => {
    const heading = makeEditor();
    heading.view.dispatch(heading.state.tr.setSelection(new AllSelection(heading.state.doc)));
    heading.chain().setHeading({ level: 2 }).run();
    expect(read(heading)).toEqual([FM, "heading:Body"]);

    const list = makeEditor();
    select(list, 3, list.state.doc.content.size - 1);
    list.chain().toggleBulletList().run();
    expect(read(list)).toEqual([FM, "bulletList:Body"]);

    const bold = makeEditor();
    bold.view.dispatch(bold.state.tr.setSelection(new AllSelection(bold.state.doc)));
    bold.chain().toggleBold().run();
    expect(read(bold)).toEqual([FM, "paragraph:Body"]);
    expect(bold.state.doc.lastChild?.firstChild?.marks.length).toBe(1);
  });
});

describe("deleting", () => {
  it("part of a fence, or the whole of one, brings it back", () => {
    const cases: [number, number, string][] = [
      [1, 2, FM],
      [FM.length, FM.length + 1, FM],
      [1 + FM.indexOf("\ntags"), 1 + FM.length, "---\ntitle: My Note\n---"],
      [1, 1 + FM.indexOf("tags"), "---\ntags: [a, b]\n---"],
      [1, 1 + FM.indexOf("My"), "---\nMy Note\ntags: [a, b]\n---"],
    ];
    for (const [from, to, want] of cases) {
      const editor = makeEditor();
      editor.view.dispatch(editor.state.tr.delete(from, to));
      expect(read(editor)).toEqual([want, "paragraph:Body"]);
    }
  });

  it("all of its text leaves an ordinary paragraph", () => {
    const editor = makeEditor();
    editor.view.dispatch(editor.state.tr.delete(1, 1 + FM.length));
    expect(read(editor)).toEqual([null, "paragraph:", "paragraph:Body"]);
    // And it is forgotten: nothing brings the old text back.
    select(editor, 1);
    type(editor, "Now prose");
    expect(read(editor)).toEqual([null, "paragraph:Now prose", "paragraph:Body"]);
  });

  it("typing over all of it leaves an ordinary paragraph", () => {
    const editor = makeEditor();
    select(editor, 1, 1 + FM.length);
    type(editor, "Prose");
    expect(read(editor)).toEqual([null, "paragraph:Prose", "paragraph:Body"]);
  });

  it("the whole note goes, however it was selected", () => {
    const all = makeEditor();
    all.view.dispatch(all.state.tr.setSelection(new AllSelection(all.state.doc)).deleteSelection());
    expect(read(all)[0]).toBeNull();
    const text = makeEditor();
    select(text, 1, text.state.doc.content.size - 1);
    text.view.dispatch(text.state.tr.deleteSelection());
    expect(read(text)[0]).toBeNull();
  });

  it("a second fence typed inside is taken out again", () => {
    const editor = makeEditor([front("---\na: 1\n--\nb: 2\n---"), para("Body")]);
    select(editor, 1 + "---\na: 1\n--".length);
    type(editor, "-");
    expect(read(editor)[0]).toBe("---\na: 1\n--\nb: 2\n---");
  });
});

describe("paste", () => {
  it("lines pasted inside keep their line breaks", () => {
    const editor = makeEditor();
    select(editor, 1 + FM.indexOf("\ntags"));
    paste(editor, "\r\na: 1\r\nb:\r\n  - c");
    expect(read(editor)).toEqual([
      FM.replace("\ntags", "\na: 1\nb:\n  - c\ntags"),
      "paragraph:Body",
    ]);
  });

  it("paragraphs pasted where the caret is when a note opens go below", () => {
    const editor = makeEditor();
    select(editor, 1);
    paste(editor, "One\n\nTwo");
    expect(read(editor)).toEqual([FM, "paragraph:One", "paragraph:Two", "paragraph:Body"]);
  });

  it("a whole note pasted into an empty one keeps its front matter", () => {
    const editor = makeEditor([para("")]);
    select(editor, 1);
    paste(editor, `${FM}\n\n# Head\n\nText`);
    expect(read(editor)[0]).toBe(FM);
    expect(read(editor)).toEqual([FM, "heading:Head", "paragraph:Text"]);
  });

  it("an example pasted into a code block at the top stays in it", () => {
    for (const below of [[], [para("Body")]]) {
      const editor = makeEditor([{ type: "codeBlock" }, ...below]);
      select(editor, 1);
      paste(editor, `${FM}\n\nmore`);
      expect(frontmatterBlock(editor.state.doc)).toBe(null);
      expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
      expect(editor.state.doc.firstChild?.textContent).toContain("title: My Note");
    }
  });

  it("prose between two rules pasted into an empty note stays prose", () => {
    const editor = makeEditor([para("")]);
    select(editor, 1);
    paste(editor, "---\n\n## Summary\n\nNote: points\n\n---\n\nMore");
    expect(frontmatterBlock(editor.state.doc)).toBe(null);
    expect(read(editor).join()).not.toContain("---");
  });

  it("cutting and pasting the whole note keeps it", () => {
    const source = makeEditor();
    const all = source.state.doc.slice(0, source.state.doc.content.size);
    const copied = source.view.serializeForClipboard(all);
    const editor = makeEditor([para("")]);
    select(editor, 1);
    paste(editor, copied.text, copied.dom.innerHTML);
    expect(read(editor)).toEqual([FM, "paragraph:Body"]);
  });

  it("text that is not at the top is never made front matter", () => {
    const editor = makeEditor([para("First"), para("")]);
    select(editor, editor.state.doc.content.size - 1);
    paste(editor, `${FM}\n\nText`);
    expect(read(editor)[0]).toBeNull();
  });
});

describe("changes made for the user", () => {
  it("chat Insert at the top goes below, all of it", () => {
    const editor = makeEditor();
    select(editor, 1);
    insertChatMarkdown(editor, "One\n\n- two", "claude", "md");
    expect(read(editor)).toEqual([FM, "paragraph:One", "bulletList:two", "paragraph:Body"]);
  });

  it("Replace all skips the fences, counts what it replaced and loses nothing", async () => {
    const editor = makeEditor([front("---\na: x-y\n---"), para("p-q")]);
    editor.commands.find({ query: "-", caseSensitive: false, wholeWord: false, regexMode: false });
    expect(await replaceAll(editor.view, "_")).toEqual({ replaced: 2, partial: false });
    expect(read(editor)).toEqual(["---\na: x_y\n---", "paragraph:p_q"]);
  });

  it("a suggestion of several lines inside it is accepted", () => {
    const editor = makeEditor();
    const from = FM.indexOf("[a, b]");
    const ann = {
      id: "a",
      type: "comment",
      author: "claude",
      status: "pending",
      content: "",
      timestamp: 0,
      range: { from, to: from + 6 },
      textSnapshot: "[a, b]",
      suggestedText: "\n  - a\n  - b",
    } as unknown as Annotation;
    expect(applySuggestion(ann, editor, new Y.Doc())).toBe(true);
    expect(read(editor)[0]).toBe("---\ntitle: My Note\ntags: \n  - a\n  - b\n---");
  });
});

describe("replacing the whole block with something that looks like a fence", () => {
  const selectAll = (editor: Editor) =>
    select(editor, 1, 1 + editor.state.doc.child(0).content.size);
  const TOML = "+++\na = 1\n+++";

  it.each([
    ["-", FM],
    ["+", TOML],
  ])("typing %s makes it text, and what follows is kept", (char, source) => {
    const editor = makeEditor([front(source), para("Body")]);
    selectAll(editor);
    for (const c of `${char} one`) type(editor, c);
    expect(read(editor)).toEqual([null, `paragraph:${char} one`, "paragraph:Body"]);
  });

  it("a pasted list keeps every line", () => {
    const editor = makeEditor();
    selectAll(editor);
    paste(editor, "- a\n- b");
    expect(read(editor)[0]).toBe(null);
    expect(editor.state.doc.textContent).toMatch(/a.*b.*Body/s);
  });
});

it("never takes a block further down that shows the same text", () => {
  const code = { type: "codeBlock", content: [{ type: "text", text: FM }] };
  const editor = makeEditor([front(FM), para("Example:"), code, para("End")]);
  editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.child(0).nodeSize));
  const after = read(editor);
  type(editor, "x");
  expect(after).toEqual([null, "paragraph:Example:", `codeBlock:${FM}`, "paragraph:End"]);
  expect(read(editor)[0]).toBe(null);
  expect(read(editor)).toHaveLength(4);
});

describe("composing with an input method", () => {
  const compose = (editor: Editor, on: boolean) =>
    Object.assign((editor.view as unknown as { input: object }).input, { composing: on });

  it("a remote edit before it ends does not stop the repair, and nor does leaving", async () => {
    for (const end of ["compositionend", "blur"]) {
      const editor = makeEditor();
      select(editor, 1);
      compose(editor, true);
      type(editor, "你好");
      const { tr, doc } = editor.state;
      editor.view.dispatch(
        tr.insertText("!", doc.content.size - 1).setMeta(ySyncPluginKey, { isChangeOrigin: true }),
      );
      expect(frontmatterBlock(editor.state.doc)).toBe(null);
      if (end !== "blur") compose(editor, false);
      editor.view.dom.dispatchEvent(new Event(end));
      await expect.poll(() => read(editor)).toEqual([FM, "paragraph:你好", "paragraph:Body!"]);
    }
  });
});

it("a paste further down leaves a first paragraph that looks like front matter alone", () => {
  const editor = makeEditor([para("---\ndraft\n---"), para("Body")]);
  select(editor, editor.state.doc.content.size - 1);
  const { tr } = editor.state;
  editor.view.dispatch(tr.insertText("!").setMeta("uiEvent", "paste"));
  expect(read(editor)[0]).toBe(null);
  expect(editor.state.doc.lastChild?.textContent).toBe("Body!");
});

it("Replace all counts nothing it would have to undo", async () => {
  const editor = makeEditor([front("---\ntitle: x\n---"), para("title: x")]);
  editor.commands.find({
    query: "title: x",
    caseSensitive: false,
    wholeWord: false,
    regexMode: false,
  });
  expect(await replaceAll(editor.view, "---")).toEqual({ replaced: 1, partial: false });
  expect(read(editor)).toEqual(["---\ntitle: x\n---", "paragraph:---"]);
});

describe("any edit", () => {
  it("leaves the front matter valid and first, or gone, and loses no typed text", () => {
    const next = mulberry32(11);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)];
    let gone = 0;
    for (let run = 0; run < 60; run++) {
      const editor = makeEditor();
      for (let i = 0; i < 12; i++) {
        const { doc } = editor.state;
        const had = frontmatterBlock(doc) !== null;
        const was = JSON.stringify(read(editor));
        const edges = [1, 4, 5, FM.length - 2, FM.length + 1];
        const at = () =>
          Math.min(
            next() < 0.4 ? pick(edges) : 1 + Math.floor(next() * (doc.content.size - 1)),
            doc.content.size - 1,
          );
        const [from, to] = [at(), at()].sort((a, b) => a - b);
        select(editor, from, next() < 0.6 ? from : to);
        const { from: a, to: b, empty } = editor.state.selection;
        const size = frontmatterBlock(doc)?.text.length ?? 0;
        // Within one fence, and not a caret at either end of it.
        const within = (x: number, y: number) =>
          a >= x && b <= y && !(empty && (a === x || a === y));
        const inFence = size > 0 && (within(1, 4) || within(size - 2, size + 1));
        const across = size > 0 && a <= size + 1 && b > size + 1;
        const typed = `q${run}w${i}`;
        const act = pick(["type", "type", "enter", "delete", "heading", "list", "quote"] as const);
        if (act === "type") type(editor, typed);
        else if (act === "enter") {
          select(editor, from);
          press(editor, "Enter");
        } else if (act === "delete") editor.view.dispatch(editor.state.tr.deleteSelection());
        else if (act === "heading") editor.chain().toggleHeading({ level: 2 }).run();
        else if (act === "list") editor.chain().toggleBulletList().run();
        else editor.chain().toggleBlockquote().run();

        const state = `run ${run} step ${i} ${act} ${from}-${to}: ${was} => ${JSON.stringify(read(editor))}`;
        const now = read(editor); // also checks that no other block is marked
        if (!had) expect(now[0], state).toBeNull();
        if (now[0] === null) {
          expect(editor.state.doc.firstChild?.attrs.markdownFrontmatter ?? null, state).toBeNull();
          gone++;
        }
        // Text typed into a fence, or over part of one, is taken out again, and typing over the
        // block and part of the body at once is refused (raw-join-guard.ts).
        if (act === "type" && !inFence && !across) expect(now.join("\n"), state).toContain(typed);
      }
    }
    expect(gone).toBeLessThan(60 * 12 * 0.8);
  }, 30_000);
});

describe("what it leaves alone", () => {
  it("a note with no front matter, and a block that was already broken", () => {
    const plain = makeEditor([para("---"), para("Body")]);
    select(plain, 4);
    type(plain, "x");
    expect(read(plain)).toEqual([null, "paragraph:---x", "paragraph:Body"]);
  });
});
