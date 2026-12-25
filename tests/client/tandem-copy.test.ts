import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { caretAt, copy, editorFor, editorOn, paste, saved } from "./clipboard-harness";

/** Selects `needle`, or the whole document. */
function select(editor: ReturnType<typeof editorOn>, needle?: string): void {
  if (needle === undefined) {
    editor.commands.selectAll();
    return;
  }
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.isTextblock && at < 0) {
      const i = node.textContent.indexOf(needle);
      if (i >= 0) at = pos + 1 + i;
    }
  });
  expect(at).toBeGreaterThan(0);
  const { doc, tr } = editor.state;
  editor.view.dispatch(tr.setSelection(TextSelection.create(doc, at, at + needle.length)));
}

/** Copies from the file `md` and pastes into another tab's empty one. */
function carried(md: string, needle?: string, into = "<p></p>"): string {
  const from = editorOn(md);
  select(from, needle);
  const { html, text } = copy(from);
  const to = editorFor("md", into);
  caretAt(to);
  paste(to, { html, text });
  return saved(to);
}

const FILE = `# Title

Para one is
wrapped by hand.

Text with note[^1], ![in](a.png) and <kbd>K</kbd>.\\
A break.

- [ ] todo
- [x] done

1) x
2) y

<details>
<summary>S</summary>
</details>

\`\`\`js title="a"
let a;
\`\`\`

| A | B |
| :- | -: |
| 1 | 2 |

[^1]: The note.
`;

describe("copying between two Markdown files", () => {
  it("carries a whole file across unchanged", () => {
    const unedited = saved(editorOn(FILE));
    expect(carried(FILE)).toBe(unedited);
    expect(unedited).toContain("<details>\n<summary>S</summary>\n</details>");
  });

  it.each<[string, string, string, string]>([
    ["a list item", "- hello there\n- two\n", "hello", "hello\n"],
    ["a heading", "# Big title\n", "Big", "Big\n"],
    ["a bold run", "Hello **big** world\n", "big", "**big**\n"],
    ["an HTML block", "<div>\nx\n</div>\n", "<div>", "\\<div>\n"],
    ["a footnote mark", "a[^1] b\n\n[^1]: n\n", "[^", "\\[^\n"],
  ])("takes part of %s as words", (_name, md, needle, out) => {
    expect(carried(md, needle)).toBe(out);
  });

  it("keeps a whole heading a heading", () => {
    expect(carried("# Big title\n\nx\n", "Big title")).toBe("# Big title\n");
  });

  it.each<[string, string, string]>([
    ["image", "a\n\n![pic](https://x.y/a.png)\n\nb\n", "![pic](https://x.y/a.png)"],
    ["horizontalRule", "a\n\n---\n\nb\n", "---"],
    ["codeBlock", "a\n\n```js\nx\n```\n\nb\n", "```js\nx\n```"],
    ["blockquote", "a\n\n> q\n\nb\n", "> q"],
  ])("keeps a selected %s", (type, md, kept) => {
    const from = editorOn(md);
    from.state.doc.forEach((node, pos) => {
      if (node.type.name !== type) return;
      from.view.dispatch(from.state.tr.setSelection(NodeSelection.create(from.state.doc, pos)));
    });
    const { html, text } = copy(from);
    const to = editorFor("md");
    caretAt(to);
    paste(to, { html, text });
    expect(saved(to).trim()).toBe(kept);
  });

  it("still knows a copy after another one, such as a drag", () => {
    const from = editorOn("Text[^1] x\n\n[^1]: n\n");
    select(from);
    const { html, text } = copy(from);
    select(from, "x");
    copy(from);
    const to = editorFor("md");
    caretAt(to);
    paste(to, { html, text });
    expect(saved(to)).toBe("Text[^1] x\n\n[^1]: n\n");
  });

  it("keeps front matter when a whole file is cut and pasted back", () => {
    const md = "---\ntitle: T\n---\n\nBody\n";
    expect(carried(md)).toBe(md);
  });

  it("does not leave a copied tag alone on a line", () => {
    expect(carried("x <br> y\n", "<br>")).toBe("\\<br>\n");
  });

  it("puts source a table cell cannot hold in as text", () => {
    const cell = "<table><tr><th><p>A</p></th></tr><tr><td><p></p></td></tr></table>";
    const from = editorOn("<div>\nx\n</div>\n");
    select(from);
    const { html, text } = copy(from);
    const to = editorFor("md", cell);
    let at = 0;
    to.state.doc.descendants((n, pos) => {
      if (n.type.name === "tableCell") at = pos + 2;
    });
    caretAt(to, at);
    paste(to, { html, text });
    expect(saved(to)).not.toMatch(/(^|[^\\])<div>/);
  });

  it("does not carry front matter into the middle of another file", () => {
    const md = carried("---\ntitle: T\n---\n\nBody\n", undefined, "<p>first</p><p></p>");
    expect(md).toContain("Body");
    expect(md).not.toMatch(/^---$/m);
  });
});

describe("the id a copy leaves in the HTML", () => {
  const source = "Text[^1]\n\n[^1]: n\n";

  it("gives nothing to a page that repeats it with other words", () => {
    const from = editorOn(source);
    select(from);
    const id = /data-tandem-copy="([^"]+)"/.exec(copy(from).html)?.[1];
    const to = editorFor("md");
    caretAt(to);
    paste(to, { html: `<p data-tandem-copy="${id}">Click here</p>`, text: "Click here" });
    expect(saved(to)).toBe("Click here\n");
  });

  it("is not used for a file of another format", () => {
    const from = editorOn(source);
    select(from);
    const { html, text } = copy(from);
    const to = editorFor("pmd");
    caretAt(to);
    paste(to, { html, text });
    let marked = 0;
    to.state.doc.descendants((n) => {
      if (n.marks.some((m) => m.type.name === "rawMarkdown")) marked++;
    });
    expect(marked).toBe(0);
  });

  it("is on no copy from a plain-text file", () => {
    const from = editorFor("txt", "<p>a</p>");
    select(from);
    expect(copy(from).html).not.toContain('data-tandem-copy="');
  });
});

describe("what other programs get", () => {
  it("leaves no space after a list item, with a unit LibreOffice reads", () => {
    const from = editorOn("- a\n- b\n");
    select(from);
    expect(copy(from).html).toMatch(/<li[^>]*><p style="margin: 0cm;?">a/);
  });

  it("draws a table's lines and a task's box, and leaves them out of a paste here", () => {
    const from = editorOn("- [x] done\n\n| A |\n| -: |\n| 1 |\n");
    select(from);
    const { html } = copy(from);
    expect(html).toContain("☑ ");
    // The box stands in for the bullet.
    expect(html).toContain("list-style-type: none");
    expect(html).toMatch(/<td style="text-align: right; border: 1px solid gray;?"/);
    expect(html).toContain('cellpadding="6"');
    // Without the kept copy, as after a restart.
    const to = editorFor("md");
    caretAt(to);
    paste(to, { html: html.replace(/ data-tandem-copy="[^"]*"/, "") });
    expect(saved(to)).toBe("- [x] done\n\n| A |\n| -: |\n| 1 |\n");
  });

  it("gives plain text one line for each block, with list and table marks", () => {
    const from = editorOn(
      "One\ntwo\n\n- a\n  - b\n\n3. x\n\n- [ ] t\n\n| A | B |\n| - | - |\n| 1 | 2 |\n",
    );
    select(from);
    expect(copy(from).text).toBe("One two\n- a\n  - b\n3. x\n- [ ] t\nA\tB\n1\t2");
  });
});
