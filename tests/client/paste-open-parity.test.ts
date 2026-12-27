import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { loadedLeaves, pastedLeaves, spaced } from "./paste-parity-harness";

let editor: Editor;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  editor = new Editor({ element: container, extensions: buildSchemaExtensions(), content: "" });
});

afterEach(() => {
  editor.destroy();
  container.remove();
});

const SAMPLES: [string, string][] = [
  ["headings", "# One\n\n## Two\n\n###### Six\n\nText"],
  ["a setext heading", "Title\n=====\n\nSub\n---\n\nText"],
  ["emphasis and code", "Some *soft*, **strong**, ~~gone~~ and `code` text."],
  ["a link and an autolink", 'See [the site](https://a.example "t") or <https://b.example>.'],
  ["a bullet list", "- one\n- two\n- three"],
  ["a nested list", "- one\n  - inner\n  - other\n- two"],
  ["an ordered list", "1. one\n2. two\n3. three"],
  ["a list starting at 4", "4. four\n5. five"],
  ["a task list", "- [ ] open\n- [x] done"],
  ["a loose list with two paragraphs", "- one\n\n  more of one\n\n- two"],
  ["a paragraph after a nested list", "- one\n  - inner\n\nAfter"],
  ["a quote", "> quoted\n> still quoted\n\nAfter"],
  ["a quote holding a list", "> - one\n> - two"],
  ["a fenced code block", "```js\nconst a = 1;\n\nconst b = 2;\n```"],
  ["a tilde fence without a language", "~~~\nplain\n~~~"],
  ["an indented code block", "**Text**\n\n    indented code\n\nAfter"],
  ["a rule", "Before\n\n---\n\nAfter"],
  ["a hard break", "**one**  \ntwo\\\nthree"],
  ["a table", "| a | b |\n| --- | :-: |\n| 1 | 2 |\n| 3 | 4 |"],
  ["escapes", "A \\*star\\*, a \\# hash and 2 \\* 3."],
  ["entities", "**A** &amp; B &lt; C &copy;"],
  ["a wrapped paragraph", "*one* line\nwraps to a second\nand a third"],
];

describe("pasted Markdown reads as the file loader reads it", () => {
  // Tandem has two Markdown readers: remark opens files, markdown-it reads a
  // paste. They stay two (the paste one runs in the browser and is small), so
  // this is the drift check: the same text must give the same blocks, in the
  // same nesting, with the same text, whichever way it arrives. A sample that
  // differs on purpose goes in KNOWN with the reason; `math-paste.test.ts`
  // holds the same rule for formulas.
  const KNOWN: Record<string, string> = {};

  it.each(SAMPLES.filter(([name]) => !(name in KNOWN)))("%s", (_name, md) => {
    expect(spaced(pastedLeaves(editor, md))).toEqual(spaced(loadedLeaves(md)));
  });

  it("sees blocks, nesting and marks (the comparison is not empty)", () => {
    expect(pastedLeaves(editor, "- a **b** [c](https://c.example)\n\n> `d`")).toEqual([
      {
        path: "bulletList>listItem",
        type: "paragraph",
        text: "a b c",
        language: null,
        mathFence: null,
        marks: ["bold", "link"],
      },
      {
        path: "blockquote",
        type: "paragraph",
        text: "d",
        language: null,
        mathFence: null,
        marks: ["code"],
      },
    ]);
  });

  it.each(SAMPLES.filter(([name]) => name in KNOWN))("%s still differs (known)", (_name, md) => {
    // When this fails the two readers agree again: delete the KNOWN entry.
    expect(spaced(pastedLeaves(editor, md))).not.toEqual(spaced(loadedLeaves(md)));
  });
});
