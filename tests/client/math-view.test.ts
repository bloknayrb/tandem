import { Editor, type JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { FindReplaceExtension } from "../../src/client/editor/extensions/find-replace";
import { inOpenMath, MathInputExtension } from "../../src/client/editor/extensions/math-input";
import { mathItems } from "../../src/client/editor/extensions/math-items";
import { MathViewExtension } from "../../src/client/editor/extensions/math-view";
import { PmdViewExtension } from "../../src/client/editor/extensions/pmd-view";
import { copiedContent } from "../../src/client/editor/utils/math-copy";
import {
  drawMath,
  type Katex,
  loadKatex,
  refuseMath,
} from "../../src/client/editor/utils/math-render";

/**
 * Formulas drawn over their source, by decorations only. Layout, hit testing
 * and fonts are `tests/e2e/math.spec.ts`'s: happy-dom has none of them.
 */

// KaTeX refuses a page without a doctype, which is what happy-dom's is.
beforeAll(() => {
  Object.defineProperty(document, "compatMode", { value: "CSS1Compat", configurable: true });
});

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const text = (t: string, ...marks: string[]): JSONContent => ({
  type: "text",
  text: t,
  ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}),
});
const para = (...content: (JSONContent | string)[]): JSONContent => ({
  type: "paragraph",
  content: content.map((c) => (typeof c === "string" ? text(c) : c)),
});
const block = (source: string, mathFence: string | null = "fence"): JSONContent => ({
  type: "codeBlock",
  attrs: { language: "math", mathFence },
  ...(source ? { content: [text(source)] } : {}),
});

function makeEditor(content: JSONContent[], format = "md") {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const getFormat = () => format;
  const editor = new Editor({
    element,
    content: { type: "doc", content },
    extensions: [
      ...buildSchemaExtensions(),
      PmdViewExtension.configure({ getFormat }),
      MathViewExtension.configure({ getFormat }),
      MathInputExtension.configure({ getFormat }),
      FindReplaceExtension,
    ],
  });
  editors.push(editor);
  return editor;
}

/** An editor whose formulas are drawn. The caret starts in the last block. */
async function drawnEditor(content: JSONContent[], format = "md") {
  const editor = makeEditor(content, format);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  await loadKatex();
  await Promise.resolve();
  // A build past its time budget leaves the rest to a later task (`laterBuild`,
  // a setTimeout 0), which a loaded Windows runner hit: one of two drawn. Tasks
  // are let run until one passes without the drawing changing.
  for (let i = 0, before = ""; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 0));
    const now = editor.view.dom.innerHTML;
    if (now === before) break;
    before = now;
  }
  return { editor, $: (sel: string) => [...editor.view.dom.querySelectorAll(sel)] };
}

/** One typed character, by the same route as a browser's. */
function type(editor: Editor, chars: string) {
  for (const ch of chars) {
    const { from, to } = editor.state.selection;
    const plain = () => editor.state.tr.insertText(ch, from, to);
    if (!editor.view.someProp("handleTextInput", (f) => f(editor.view, from, to, ch, plain)))
      editor.view.dispatch(plain());
  }
}
const press = (editor: Editor, key: string) =>
  editor.view.someProp("handleKeyDown", (f) =>
    f(editor.view, new KeyboardEvent("keydown", { key, bubbles: true })),
  );

describe("mathItems", () => {
  const items = (...content: JSONContent[]) =>
    mathItems(makeEditor(content).state.doc).map((i) => [i.source, i.display]);

  it("finds inline formulas, display runs and blocks, and leaves prices alone", () => {
    expect(items(para("a $x$ and $$y$$, $5 to $10"), block("z"))).toEqual([
      ["x", false],
      ["y", true],
      ["z", true],
    ]);
  });

  it("skips code, and reads GitHub's backtick form without the backticks", () => {
    expect(items(para(text("$x$", "code"), " $`y`$"))).toEqual([["y", false]]);
  });

  it("covers the source with its dollars", () => {
    const doc = makeEditor([para("a $x$ b")]).state.doc;
    const [it0] = mathItems(doc);
    expect(doc.textBetween(it0.from, it0.to)).toBe("$x$");
  });
});

describe("what a document draws", () => {
  it("draws formulas and hides their source, without changing the document", async () => {
    const { editor, $ } = await drawnEditor([para("a $x^2$ b"), block("y"), para("end")]);
    expect($(".math-drawn .katex")).toHaveLength(2);
    expect($(".drawn-hide").map((e) => e.textContent)).toEqual(["$x^2$", "y"]);
    expect(editor.getText()).toContain("a $x^2$ b");
  });

  it.each(["pmd", "txt", "html"])("draws nothing in a .%s file", async (format) => {
    const { $ } = await drawnEditor([para("a $x$ b"), para("end")], format);
    expect($(".math-drawn")).toHaveLength(0);
  });

  it("shows the source of the formula the caret is in, and only that one", async () => {
    const { editor, $ } = await drawnEditor([para("$x$ and $y$"), para("end")]);
    editor.commands.setTextSelection(3);
    expect($(".math-source").map((e) => e.textContent)).toEqual(["$x$"]);
    expect($(".math-drawn")).toHaveLength(1);
    editor.commands.setTextSelection(8);
    expect($(".math-source")).toHaveLength(0);
  });

  it("keeps formulas drawn under a selection that runs past them", async () => {
    const { editor, $ } = await drawnEditor([para("a $x$ b"), para("end")]);
    const all = TextSelection.create(editor.state.doc, 1, 8);
    editor.view.dispatch(editor.state.tr.setSelection(all));
    expect($(".math-drawn")).toHaveLength(1);
  });

  it("keeps a block's drawing under its source while it is edited, or says what is wrong", async () => {
    const { editor, $ } = await drawnEditor([block("y"), para("end")]);
    editor.commands.setTextSelection(2);
    expect($(".drawn-editing + .drawn-preview .katex")).toHaveLength(1);
    type(editor, "{");
    expect($(".drawn-preview .katex")).toHaveLength(0);
    expect($(".drawn-problem")[0].textContent).toMatch(/Expected '}'/);
  });

  it("leaves a formula it cannot draw as its source, with the reason", async () => {
    const { $ } = await drawnEditor([para(String.raw`a $\frac{a$ b`), para("end")]);
    expect($(".math-drawn")).toHaveLength(0);
    expect($(".drawn-error")[0].getAttribute("title")).toMatch(/end of input/);
  });

  it("shows the source a find match is in", async () => {
    const { editor, $ } = await drawnEditor([para("a $xyz$ b"), para("end")]);
    editor.commands.find({
      query: "xyz",
      caseSensitive: false,
      wholeWord: false,
      regexMode: false,
    });
    // The match's own mark splits the source into several spans.
    expect(
      $(".math-source")
        .map((e) => e.textContent)
        .join(""),
    ).toBe("$xyz$");
  });

  it("collapses white space only in a formula that spans lines", async () => {
    const { $ } = await drawnEditor([para("$x$ $a\n+b$"), para("end")]);
    expect($(".drawn-hide-lines").map((e) => e.textContent)).toEqual(["$a\n+b$"]);
  });
});

describe("typing", () => {
  it.each([
    ["$x", true],
    ["$a*b", true],
    [String.raw`$\alpha + `, true],
    ["$x_1 + ", true],
    ["$2x_i", true],
    [String.raw`$2 \times \text{speed} + `, true],
    ["$5 *bold", false],
    ["$5, total = 10 and *it", false],
    ["$5 for my_file and *it", false],
    ["$HOME is ", false],
    ["Run `echo $HOME`", false],
    ["$`x_1", true],
    ["**$PATH**", false],
    ["**set $PATH**", false],
    ["_$HOME_", false],
    ["$ab**", true],
    ["Set $max_retries to 3, then **save**", false],
    ["Set $user_id, see example.com ", false],
    ["in ${HOME} as *it*", false],
    [String.raw`$\int f^2 dx dy *`, true],
    [String.raw`$x_1 = 2 \text{ for all of } y *`, true],
    ["$ab = c*d", true],
    ["$x$ and *it", false],
    ["$ x", false],
    ["no dollars", false],
  ])("%j is an open formula: %s", (t, open) => {
    expect(inOpenMath(t)).toBe(open);
  });

  it("holds the Markdown shortcuts back inside a formula only", () => {
    const editor = makeEditor([para("s ")]);
    editor.commands.setTextSelection(3);
    type(editor, "$a*b*c$ and *it*");
    expect(editor.getText()).toBe("s $a*b*c$ and it");
    expect(editor.getJSON().content?.[0].content?.at(-1)).toEqual(text("it", "italic"));
  });

  it("makes no link of what looks like an address inside a formula", () => {
    const editor = makeEditor([para("s ")]);
    editor.commands.setTextSelection(3);
    type(editor, "$a = p.me + 1$ and p.me ");
    const line: JSONContent[] = editor.getJSON().content?.[0].content ?? [];
    const linked = line.filter((n) => n.marks);
    expect(editor.getText()).toBe("s $a = p.me + 1$ and p.me ");
    expect(linked.map((n) => n.text)).toEqual(["p.me"]);
    expect(mathItems(editor.state.doc).map((i) => i.source)).toEqual(["a = p.me + 1"]);
  });

  it("types an ordinary space after a formula where the browser hands over a no-break one", () => {
    const editor = makeEditor([para("$a\n+b$")]);
    editor.commands.setTextSelection(7);
    type(editor, "\u00a0");
    expect(editor.getText()).toBe("$a\n+b$ ");
  });

  it("follows a clicked formula that an edit moves before the caret gets there", async () => {
    const { editor, $ } = await drawnEditor([para("a long first line"), para("$x$ b"), para("c")]);
    vi.useFakeTimers();
    try {
      $(".math-drawn")[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
      editor.commands.deleteRange({ from: 0, to: 19 });
      vi.runAllTimers();
    } finally {
      vi.useRealTimers();
    }
    expect(editor.getText()).toMatch(/^\$x\$ b/);
    expect(editor.state.selection.from).toBe(4);
  });

  it("keeps a no-break space typed after a formula on one line", () => {
    const editor = makeEditor([para("$a$")]);
    editor.commands.setTextSelection(4);
    type(editor, "\u00a0");
    expect(editor.getText()).toBe("$a$\u00a0");
  });

  it("goes by the block a chain has reached when it toggles a code block", () => {
    const editor = makeEditor([para("p"), block("x")]);
    editor.commands.setTextSelection(1);
    editor.chain().setTextSelection(4).toggleCodeBlock().run();
    expect(editor.getJSON().content?.[1]).toMatchObject({
      type: "codeBlock",
      attrs: { language: null, mathFence: null },
    });
  });

  it("opens a block on $$ and Enter, and leaves it the same way", () => {
    const editor = makeEditor([{ type: "paragraph" }]);
    type(editor, "$$");
    press(editor, "Enter");
    type(editor, "x");
    expect(editor.getJSON().content?.[0]).toMatchObject(block("x"));
    editor.view.dispatch(editor.state.tr.insertText("\n$$"));
    press(editor, "Enter");
    type(editor, "after");
    expect(editor.getJSON().content).toMatchObject([block("x"), para("after")]);
  });

  it("does not open a block in a file without math", () => {
    const editor = makeEditor([{ type: "paragraph" }], "txt");
    type(editor, "$$");
    press(editor, "Enter");
    expect(editor.isActive("codeBlock")).toBe(false);
  });

  it("leaves a typed $$ line alone in a block of a file saved as another format", () => {
    const editor = makeEditor([block("x\n$$")], "pmd");
    editor.commands.setTextSelection(5);
    press(editor, "Enter");
    expect(editor.getText()).toMatch(/^x\n\$\$/);
  });

  it("still converts bold, code and links around a shell variable", () => {
    const editor = makeEditor([para("s ")]);
    editor.commands.setTextSelection(3);
    type(editor, "`$HOME` **$PATH** $max_retries to **it**");
    const line: JSONContent[] = editor.getJSON().content?.[0].content ?? [];
    expect(line.filter((n) => n.marks).map((n) => n.text)).toEqual(["$HOME", "$PATH", "it"]);
  });

  it("turns a math block into an ordinary code block, not a paragraph of LaTeX", () => {
    const editor = makeEditor([block("x")]);
    editor.commands.setTextSelection(1);
    editor.commands.toggleCodeBlock();
    expect(editor.getJSON().content?.[0]).toMatchObject({
      type: "codeBlock",
      attrs: { language: null, mathFence: null },
    });
  });
});

describe("a file without math", () => {
  it("toggles a ```math block back to a paragraph, as any code block", () => {
    const editor = makeEditor([block("x")], "pmd");
    editor.commands.setTextSelection(1);
    editor.commands.toggleCodeBlock();
    expect(editor.getJSON().content?.[0].type).toBe("paragraph");
  });
});

describe("copying", () => {
  const copied = (content: JSONContent[], from = 0, to?: number) => {
    const { doc } = makeEditor(content).state;
    const out = copiedContent(doc.slice(from, to ?? doc.content.size));
    return out.textBetween(0, out.size, "|");
  };

  it("gives a whole block its dollars back", () => {
    expect(copied([para("a"), block("x"), para("b")])).toBe("a|$$\nx\n$$|b");
    expect(copied([para("a"), block("x", "compact")])).toBe("a|$$x$$");
  });

  it("does so for a selection inside one list too", () => {
    const item = (...content: JSONContent[]): JSONContent => ({ type: "listItem", content });
    const list = { type: "bulletList", content: [item(para("a"), block("x")), item(para("b"))] };
    const { doc } = makeEditor([list]).state;
    expect(copied([list], 3, doc.content.size - 3)).toContain("$$\nx\n$$");
  });

  it("leaves other code alone, whatever fence it was pasted with", () => {
    const js = { ...block("x"), attrs: { language: "js", mathFence: "fence" } };
    expect(copied([para("a"), js])).toBe("a|x");
  });

  it("copies only what was selected inside one block", () => {
    expect(copied([block("abc")], 2, 4)).toBe("bc");
    const quote = { type: "blockquote", content: [block("abc")] };
    expect(copied([quote], 3, 5)).toBe("bc");
    expect(copied([{ type: "blockquote", content: [quote] }], 4, 6)).toBe("bc");
  });
});

describe("what KaTeX is given", () => {
  it("refuses macros, and what would take too long", () => {
    expect(refuseMath(String.raw`\def\a{b}`)).toMatch(/macros/);
    expect(refuseMath(String.raw`\newcommand{\a}{b}`)).toMatch(/macros/);
    expect(refuseMath("x".repeat(10_001))).toMatch(/too long/);
    expect(refuseMath("{".repeat(101))).toMatch(/too deeply/);
    expect(refuseMath("&".repeat(2001))).toMatch(/too many cells/);
  });

  it("lets commands that only start like one through", () => {
    for (const ok of [
      String.raw`\left( x \right)`,
      String.raw`\leq \longrightarrow`,
      String.raw`\deg`,
    ])
      expect(refuseMath(ok)).toBeNull();
  });

  it("does not hand KaTeX a refused formula, and trusts no source", () => {
    const render = vi.fn();
    const katex: Katex = { render };
    drawMath(katex, String.raw`\def\a{b}\a`, false);
    expect(render).not.toHaveBeenCalled();
    drawMath(katex, "x", true);
    expect(render.mock.calls[0][2]).toMatchObject({ trust: false, displayMode: true, maxSize: 50 });
  });

  it("turns away what nests deeply without a brace, before the browser lays it out", async () => {
    const katex = await loadKatex();
    const nested = (n: number) => drawMath(katex, `${String.raw`\tiny `.repeat(n)}x`, false);
    expect(nested(400)).toEqual({ error: expect.stringMatching(/too deeply/) });
    expect(nested(20)).toHaveProperty("el");
    const fractions = `${String.raw`\frac{1}{`.repeat(30)}x${"}".repeat(30)}`;
    expect(drawMath(katex, fractions, true)).toHaveProperty("el");
  });

  it("measures the drawing, whatever the brace count was told by a comment", async () => {
    const hidden = `%${"}".repeat(1500)}\n${"{".repeat(850)}x${"}".repeat(850)}`;
    expect(refuseMath(hidden)).toBeNull();
    const drawn = drawMath(await loadKatex(), hidden, true);
    expect(drawn).toEqual({ error: expect.stringMatching(/too deeply/) });
  });

  it("draws a link command as an error, never as a link", async () => {
    const d = drawMath(await loadKatex(), String.raw`\href{javascript:alert(1)}{x}`, false);
    expect("el" in d ? d.el.querySelector("a") : null).toBeNull();
  });
});
