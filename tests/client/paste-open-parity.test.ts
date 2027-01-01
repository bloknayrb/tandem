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
  // List spacing: a blank line between items is the list's, one inside an item is the item's.
  ["a blank line inside one item only", "- one\n\n  more\n- two"],
  ["a code block after a blank line in an item", "- one\n\n  ```\n  x\n  ```\n- two"],
  ["a blank line after a nested list", "- a\n  - b\n\n- c"],
  ["a blank line inside a nested list", "- a\n  - b\n\n  - c\n- d"],
  ["a nested list after a blank line", "1. one\n\n   - inner\n2. two"],
  ["a loose list in a quote", "> - a\n>\n> - b"],
  ["a loose task list", "- [ ] a\n\n- [x] b"],
  ["an item ending in an empty quote line", "- a\n  > q\n  >\n- b"],
  ["an item holding only an empty quote", "- a\n  >\n- b"],
  ["a nested list ending in an empty quote line", "- a\n  - b\n    > q\n    >\n- c"],
  ["a line of one non-breaking space between items", "- a\n\u00a0\n- b"],
  ["a blank line inside an unclosed fence in an item", "- a\n\n  ```\n  x\n\n- b"],
  ["a blank line after a fence in an item", "- a\n  ```\n  x\n  ```\n\n- b"],
  ["a loose list two quotes deep", "> > - a\n> >\n> > - b"],
  ["a blank line inside an unclosed fence in a nested item", "- a\n  - b\n\n    ```\n    x\n\n- c"],
  ["a quote straight after a nested list", "- a\n  - b\n  > q\n- c"],
  ["a fence straight after a nested list", "- a\n  - b\n  ```\n  x\n  ```\n- c"],
  ["a paragraph after a nested list and a blank line", "- a\n  - b\n\n  more\n- c"],
  ["a quoted list ending in an empty quote line, in an item", "- a\n  > - b\n  >\n- c"],
  ["a quoted list, an empty quote line, then quoted text", "- a\n  > - b\n  >\n  > text\n- c"],
  ["a nested list ending in an empty item, then a blank line", "- a\n  -\n\n  more\n- c"],
  ["a nested list ending in an empty item, then text", "- a\n  - b\n  -\n- c"],
  ["a used definition straight after a heading in an item", "- # H\n  [x]: /u\n- b\n\n[x]"],
  ["a used definition between two blocks of an item", "- # H\n  [x]: /u\n  para\n- b\n\n[x]"],
  ["a used definition after a blank line in an item", "- a [x]\n\n  [x]: /u\n- b"],
  ["an empty item, then a blank line", "-\n\n- b"],
  ["a blank line after a nested list in a quote", "> - a\n>   - b\n>\n> - c"],
  ["a quote", "> quoted\n> still quoted\n\nAfter"],
  ["a quote holding a list", "> - one\n> - two"],
  ["a fenced code block", "```js\nconst a = 1;\n\nconst b = 2;\n```"],
  ["a tilde fence without a language", "~~~\nplain\n~~~"],
  ["an indented code block", "**Text**\n\n    indented code\n\nAfter"],
  ["a rule", "Before\n\n---\n\nAfter"],
  ["a hard break", "**one**  \ntwo\\\nthree"],
  ["a table", "| a | b |\n| --- | :-: |\n| 1 | 2 |\n| 3 | 4 |"],
  ["a table whose separator line has no spaces", "| a | b |\n|---|:-----:|\n| 1 | 2 |"],
  ["a table without outer pipes", "a | b\n--- | :-:\n1 | 2"],
  ["a table in a quote", "> | a | b |\n> |---|:---:|\n> | 1 | 2 |"],
  ["a table in an item", "- x\n\n  | a | b |\n  |---|:---:|\n  | 1 | 2 |"],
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
  // `targets` says where it differs: into a Markdown file, into a target of
  // no known format, or both.
  type Target = "md" | "none";
  const KNOWN: Record<string, { why: string; targets: Target[] }> = {
    "a wrapped paragraph": {
      why:
        "Text with no block syntax in it is ordinary lines, not a Markdown document: pasted " +
        "into a Markdown file each line stays a line (`markdownToSlice`, the `break` line ends).",
      targets: ["md"],
    },
    "a blank line after a nested list in a quote": {
      why:
        "The file loader (remark) does not count the `>` line after a nested list inside a " +
        "quote as a blank line between the outer items, though it counts the same line " +
        "outside a quote. The paste counts both, which is what the text says.",
      targets: ["md", "none"],
    },
    ...Object.fromEntries(
      [
        "a used definition straight after a heading in an item",
        "a used definition between two blocks of an item",
        "a used definition after a blank line in an item",
      ].map((name) => [
        name,
        {
          why:
            "A link definition that is used: the file loader keeps the definition and the " +
            "reference as written, the paste resolves the link and the definition leaves no " +
            "block. After a blank line in an item, the paste then reads that blank line as " +
            "one between the items.",
          targets: ["md", "none"] as Target[],
        },
      ]),
    ),
  };
  const differs = (name: string, target: Target): boolean =>
    KNOWN[name]?.targets.includes(target) ?? false;
  const read = {
    md: (md: string) => [pastedLeaves(editor, md, { format: "md" }), loadedLeaves(editor, md)],
    none: (md: string) => [spaced(pastedLeaves(editor, md)), spaced(loadedLeaves(editor, md))],
  };

  // Into a Markdown document, as a real paste goes (`editor-props.ts` passes
  // the tab's format): line ends are kept, so the two are compared as read.
  it.each(SAMPLES.filter(([name]) => !differs(name, "md")))(
    "%s, into a Markdown file",
    (_name, md) => {
      const [pasted, loaded] = read.md(md);
      expect(pasted).toEqual(loaded);
    },
  );

  // Into a target of no known format a wrapped line is a space.
  it.each(SAMPLES.filter(([name]) => !differs(name, "none")))(
    "%s, into a target of no known format",
    (_name, md) => {
      const [pasted, loaded] = read.none(md);
      expect(pasted).toEqual(loaded);
    },
  );

  it("sees blocks, nesting, attributes, marks and inline nodes (the comparison is not empty)", () => {
    expect(
      pastedLeaves(
        editor,
        '4. a **b** [c](https://c.example "t")\n\n###### H\n\n`d`  \ne\n\n- [x] f',
        { format: "md" },
      ),
    ).toEqual([
      {
        path: 'orderedList{"start":4}>listItem',
        type: "paragraph",
        attrs: "",
        text: "a b c",
        language: null,
        mathFence: null,
        marks: ["bold", 'link(https://c.example "t")'],
      },
      {
        path: "",
        type: "heading",
        attrs: '{"level":6}',
        text: "H",
        language: null,
        mathFence: null,
        marks: [],
      },
      {
        path: "",
        type: "paragraph",
        attrs: "",
        text: "d⟨hardBreak⟩e",
        language: null,
        mathFence: null,
        marks: ["code"],
      },
      {
        path: 'bulletList>listItem{"checked":true}',
        type: "paragraph",
        attrs: "",
        text: "f",
        language: null,
        mathFence: null,
        marks: [],
      },
    ]);
  });

  it.each(SAMPLES.filter(([name]) => name in KNOWN))("%s still differs (known)", (name, md) => {
    // When this fails the two readers agree again: take the target out of the entry.
    for (const target of KNOWN[name].targets) {
      const [pasted, loaded] = read[target](md);
      expect(pasted, target).not.toEqual(loaded);
    }
  });

  it("a used definition's own line is not a blank line", () => {
    // markdown-it leaves no block for it, so the lines it took look like a gap.
    for (const md of ["- # H\n  [x]: /u\n- b\n\n[x]", "- # H\n  [x]: /u\n  para\n- b\n\n[x]"]) {
      const paths = pastedLeaves(editor, md, { format: "md" }).map((leaf) => leaf.path);
      expect(paths.join(" ")).not.toContain("spread");
    }
  });

  it("every KNOWN entry names a sample", () => {
    const names = SAMPLES.map(([name]) => name);
    for (const name of Object.keys(KNOWN)) expect(names).toContain(name);
  });
});
