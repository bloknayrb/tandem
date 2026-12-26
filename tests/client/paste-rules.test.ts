import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isRaw } from "../../src/client/editor/extensions/markdown-html";
import {
  buildPlainTextSlice,
  isHandWrapped,
  pasteAsText,
} from "../../src/client/editor/utils/plain-paste";
import { insertChatMarkdown } from "../../src/client/panels/chat-insert";
import { type Clip, caretAt, editorFor, editorOn, paste, saved } from "./clipboard-harness";

/** The `.md` file after `clip` goes into an empty one. */
function pasted(clip: Clip): string {
  const editor = editorFor("md");
  caretAt(editor);
  paste(editor, clip);
  return saved(editor);
}

const blocks = (text: string, format: string): string[] => {
  const { schema } = editorFor(format);
  return buildPlainTextSlice(text, schema, [], { format }).content.content.map((n) =>
    n.textBetween(0, n.content.size, "", (leaf) => (leaf.type.name === "hardBreak" ? "⏎" : "")),
  );
};

const WRAPPED =
  "The committee met on Tuesday to go over the budget for the coming year and\n" +
  "decided that the figures from the last quarter should be looked at again by\n" +
  "an outside accountant before anyone signs the lease on the second building\n" +
  "downtown.";

describe("plain text into a Markdown file", () => {
  it("starts a paragraph at a blank line and breaks the line inside one", () => {
    expect(blocks("a\nb\n\nc", "md")).toEqual(["a⏎b", "c"]);
  });

  it("gives each line a paragraph when there is no blank line", () => {
    expect(blocks("a\nb\nc", "md")).toEqual(["a", "b", "c"]);
  });

  it("keeps text wrapped by hand as one paragraph", () => {
    expect(blocks(WRAPPED, "md")).toEqual([WRAPPED]);
    expect(pasted({ text: WRAPPED })).toBe(`${WRAPPED}\n`);
  });

  it.each<[string, string]>([
    ["an address", "Robin Example\n12 Main Street\nNewark, New Jersey 07102"],
    [
      "names with titles",
      "Alexandra Montgomery, Senior Vice President of Regional Operations\n" +
        "Christopher Vandenberg, Associate Director of Customer Relations\n" +
        "Maximilian Featherstone, Principal Engineer for Embedded Systems",
    ],
    [
      "phone numbers",
      "555 010 0100 555 010 0101 555 010 0102 555 010 0103 555 010 0104\n" +
        "555 010 0110 555 010 0111 555 010 0112 555 010 0113 555 010 0114\n" +
        "555 010 0120 555 010 0121 555 010 0122 555 010 0123 555 010 0124",
    ],
    [
      "a log",
      "2026-12-25T01:00:00Z info the server started and is listening for calls\n" +
        "2026-12-25T01:00:01Z info the server accepted a new connection from it\n" +
        "2026-12-25T01:00:02Z info the server closed the connection that it had",
    ],
    [
      "one sentence on each line",
      "call the plumber about the leaking tap in the upstairs bathroom today.\n" +
        "send the signed lease back to the agent before the end of this week.\n" +
        "book the train tickets for the conference while they are still cheap.",
    ],
    [
      "error lines",
      "Error in module foo at line with bad input value and stuff there x\n" +
        "error in module bar at line with bad input value and stuff there y\n" +
        "error in module baz at line with bad input value and stuff there z",
    ],
    [
      "rows of values",
      "Apples, oranges, pears, grapes, melons, cherries, plums and peaches\n" +
        "red, orange, green, purple, yellow, dark red, blue and a light pink\n" +
        "autumn, winter, autumn, autumn, summer, summer, late summer, summer",
    ],
    [
      "steps in lower case",
      "open the settings window and pick the page called appearance there\n" +
        "turn on the switch that says reduce motion and wait for a second\n" +
        "close the window again and look at how the panel slides open now",
    ],
    [
      "a sonnet",
      "Shall I compare thee to a summer's day?\n" +
        "Thou art more lovely and more temperate:\n" +
        "Rough winds do shake the darling buds of May,\n" +
        "And summer's lease hath all too short a date;",
    ],
  ])("does not take %s for wrapped text", (_name, text) => {
    expect(isHandWrapped(text.split("\n"))).toBe(false);
  });
});

describe("text into a plain-text file", () => {
  it("goes in line for line, blank lines and Markdown included", () => {
    const text = "# not a heading\r\n\r\n- 2*3*4\n  kept **as is**\n\n\nend";
    expect(blocks(text, "txt")).toEqual([
      "# not a heading",
      "",
      "- 2*3*4",
      "  kept **as is**",
      "",
      "",
      "end",
    ]);
  });

  it("takes the text even when the clipboard has HTML too", () => {
    const editor = editorFor("txt");
    caretAt(editor);
    paste(editor, { html: "<p>a <b>b</b></p><p>c</p>", text: "a b\n\nc" });
    expect(editor.state.doc.toString()).toBe('doc(paragraph("a b"), paragraph, paragraph("c"))');
  });
});

describe("an address pasted as plain text over a selection", () => {
  const link = "https://example.com";

  it.each([
    ["goes into a plain-text file as its text", "txt", link],
    ["links the words in a Markdown file", "md", "here"],
  ])("%s", (_name, format, text) => {
    const editor = editorFor(format, "<p>here</p>");
    editor.commands.setTextSelection({ from: 1, to: 5 });
    pasteAsText(editor.view, link);
    expect(editor.state.doc.textContent).toBe(text);
  });

  it("goes into an HTML block as its text", () => {
    const editor = editorOn("<div>here</div>\n");
    const at = editor.state.doc.textContent.indexOf("here") + 1;
    editor.commands.setTextSelection({ from: at, to: at + 4 });
    pasteAsText(editor.view, link);
    expect(saved(editor)).toBe(`<div>${link}</div>\n`);
  });

  it("is never pasted by an event without the text on it", () => {
    const calls = readdirSync("src/client", { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(?:ts|svelte)$/.test(file))
      .filter((file) => readFileSync(`src/client/${file}`, "utf8").includes(".pasteText("))
      .map((file) => file.replaceAll("\\", "/"));
    expect(calls).toEqual(["editor/utils/plain-paste.ts"]);
  });
});

describe("a chat message put into a plain-text file", () => {
  it("is not read as Markdown", () => {
    const editor = editorFor("txt");
    insertChatMarkdown(editor, "**Note**  \nnext line", "claude", "txt");
    expect(editor.state.doc.toString()).toBe(
      'doc(paragraph("**Note**  "), paragraph("next line"))',
    );
  });
});

it("puts a chat message into a code block as its lines", () => {
  const editor = editorOn("```js\nx = 0\n```\n");
  caretAt(editor);
  insertChatMarkdown(editor, "\na = 1\r\n# b *c*", "claude", "md");
  expect(saved(editor)).toBe("```js\nx = 0\na = 1\n# b *c*\n```\n");
});

describe("a definition nothing refers to", () => {
  const paragraphs = (text: string): string[] => {
    const editor = editorFor("md");
    caretAt(editor);
    paste(editor, { text });
    const { doc } = editor.state;
    return doc.content.content.map(
      (n) => `${n.type.name}: ${n.textBetween(0, n.content.size, "", "⏎")}`,
    );
  };

  it.each<[string, string[]]>([
    ["# T\n\n[^1]: The note which\nwraps on.", ["[^1]: The note which\nwraps on."]],
    ["# T\n\n[^1]: Line one\n    line two", ["[^1]: Line one\nline two"]],
    ["# T\n\n[^1]: a\n[^2]: b\n\nend", ["[^1]: a", "[^2]: b", "end"]],
    ["# T\n\n[foo]: /url\n  'title'", ["[foo]: /url\n'title'"]],
    ["# T\n\n[^1]: a\n> [^2]: b", ["[^1]: a", "[^2]: b"]],
  ])("keeps all its lines: %j", (text, expected) => {
    expect(
      paragraphs(text)
        .slice(1)
        .map((p) => p.replace(/^\w+: /, "")),
    ).toEqual(expected);
  });
});

describe("the blank lines of a pasted list", () => {
  it.each([
    "- a\n  > quoted\n- b\n",
    "- > a\n- > b\n",
    "- > a\n\n- > b\n",
    "- a\n\n  > quoted\n\n- b\n",
    "- a\n  > - in\n  >\n  > - ner\n- b\n",
  ])("stay as they are: %j", (text) => {
    expect(pasted({ text })).toBe(text);
  });
});

describe("Markdown text", () => {
  it.each<[string, string]>([
    ["arithmetic", "Use 2*3*4 here"],
    ["names with underscores", "call foo_bar_baz now"],
    ["a name after a dot", "Call obj._reset_ before use"],
    ["a call", "then _init_() runs"],
  ])("does not read %s as emphasis", (_name, text) => {
    const editor = editorFor("md");
    caretAt(editor);
    paste(editor, { text });
    expect(editor.state.doc.toString()).toBe(`doc(paragraph("${text}"))`);
  });

  it("does not read it in pasted HTML either", () => {
    const editor = editorFor("md");
    caretAt(editor);
    paste(editor, { html: "<p>2*3*4 and **x**</p>", text: "2*3*4 and **x**" });
    expect(editor.state.doc.toString()).toBe('doc(paragraph("2*3*4 and **x**"))');
  });

  it.each([
    "- [ ] todo\n- [x] done\n",
    "- a\n\n- b\n",
    "| A | B |\n| :- | -: |\n| 1 | 2 |\n",
    "Inline ![pic](https://x.test/a.png) image\n\n- a\n",
    "Press <kbd>K</kbd> **now**\n",
    "# T\n\none\ntwo\n",
  ])("comes back as it was: %j", (md) => {
    expect(pasted({ text: md })).toBe(md);
  });

  it("does not link the address inside an image's source", () => {
    expect(pasted({ text: "**x** ![pic](https://x.test/a.png) y" })).toBe(
      "**x** ![pic](https://x.test/a.png) y\n",
    );
  });
});

/** The source the saved file holds once it is opened again. */
function sourceAfterReload(md: string): string[] {
  const found: string[] = [];
  editorOn(md).state.doc.descendants((node) => {
    if (isRaw(node)) found.push(node.textContent);
    else if (node.marks.some((m) => m.type.name === "rawMarkdown")) found.push(node.text ?? "");
  });
  return found;
}

describe("Markdown text cannot carry HTML into the file", () => {
  it.each<[string, string]>([
    [
      "a title with encoded line ends",
      `a ![p](https://a.b/x.png "t&#13;&#13;<script>alert(1)</script>&#13;&#13;") b`,
    ],
    ["a tag begun in the alt text", `a ![x <img title="](https://a.b/x.png)" src=x onerror=y> b`],
    ["a comment begun in the alt text", "a ![x <!--](https://a.b/x.png) hidden --> b"],
    ["a tag on a line of its own", "# h\n\n<kbd>\n<script>alert(1)</script>\n<img src=x>"],
    ["a break on a line of its own", "# h\n\nx\n\n<br>\n<script>alert(1)</script>"],
    ["a tag beside an empty link", "# h\n\n<br>[](x)\n<script>alert(1)</script>"],
    ["a tag after an empty link", "# h\n\n[](x)<br>\n<script>alert(1)</script>"],
    [
      "a tag beside an image that is refused",
      `# h\n\n<br>![](https://a.b/x "a|b")\n<script>alert(1)</script>`,
    ],
    ["a tag before an encoded line end", "**n**\n\n<sub>&#10;<img src=x onerror=alert(1)>"],
    ["a tag before an encoded return", "**n**\n\n<br>&#13;<script>alert(1)</script>"],
    [
      "an image that reads as CDATA",
      "# h\n\n<![CDATA[x]](https://a.b/x.png)> y\n<img src=x onerror=alert(1)>\n\n<script>alert(2)</script>",
    ],
    [
      "an image that reads as CDATA within a line",
      "# h\n\nhi <![CDATA[x]](https://a.b/x.png)> <img src=x onerror=alert(1)> ]]>",
    ],
    ["a tag alone in a quote", "> <br>[](x)\n> <script>alert(1)</script>"],
    ["a file address encoded twice", "a ![x](file&amp;colon;//evil/s.png) b"],
    ["a script address encoded twice", "a ![x](javascript&amp;colon;y) b"],
    ["a network path encoded twice", "a ![x](/&amp;bsol;evil.com/s.png) b"],
  ])("%s", (_name, text) => {
    for (const run of sourceAfterReload(pasted({ text }))) {
      expect(run).not.toMatch(/<|file:|javascript:|\\(?!&)/);
    }
  });

  it("keeps an ordinary address with & in it", () => {
    const text = "**a** ![x](https://a.b/x?c=1&d=2) b";
    expect(pasted({ text })).toBe(`${text}\n`);
  });
});

describe("HTML", () => {
  it.each<[string, string, string]>([
    ["a normal-weight b", `<b style="font-weight:normal"><p>a</p></b>`, "a\n"],
    ["blank paragraphs", "<p>a</p><p>&nbsp;</p><p><br></p><p>b</p>", "a\n\nb\n"],
    ["two line breaks as a new paragraph", "a<br><br>b", "a\n\nb\n"],
    ["scripts and buttons", "<p>a</p><script>x()</script><button>Copy</button>", "a\n"],
    [
      "bold in a header cell",
      "<table><tr><th><b>A</b></th></tr><tr><td>1</td></tr></table>",
      "| A |\n| - |\n| 1 |\n",
    ],
    ["bold in a heading", "<h2><strong>T</strong></h2>", "## T\n"],
  ])("%s", (_name, html, md) => {
    expect(pasted({ html })).toBe(md);
  });

  it("drops a link title that only repeats the address", () => {
    expect(pasted({ html: `<p><a href="https://x.test/" title="https://x.test/">x</a></p>` })).toBe(
      "[x](https://x.test/)\n",
    );
    expect(pasted({ html: `<p><a href="https://x.test/" title="More">x</a></p>` })).toBe(
      `[x](https://x.test/ "More")\n`,
    );
  });

  it.each<[string, string, string]>([
    ["a blank line inside a span", "<div><span>One<br><br>Two</span></div>", "One\n\nTwo\n"],
    [
      "a drawn blank line inside a span",
      `<div><span style="white-space:pre-wrap">One\n\nTwo</span></div>`,
      "One\n\nTwo\n",
    ],
    ["blocks inside a font", "<font><div>one</div><br><div>two</div></font>", "one\n\ntwo\n"],
    ["a break before a nested list", "<ul><li>a<br><ul><li>b</li></ul></li></ul>", "- a\n  - b\n"],
    [
      "code with a box for each line",
      `<pre><code class="language-js"><div>let a;</div><div><br></div><div>let b;</div></code></pre>`,
      "```js\nlet a;\n\nlet b;\n```\n",
    ],
    ["a button in a sentence", "<p>Click <button>Save</button> now</p>", "Click Save now\n"],
    [
      "a copy button in one",
      "<p>Press <button>Copy link</button> now</p>",
      "Press Copy link now\n",
    ],
    [
      "a button on a code block",
      "<div><button>Kopieren</button><pre><code>x</code></pre></div>",
      "```\nx\n```\n",
    ],
  ])("%s", (_name, html, md) => {
    expect(pasted({ html })).toBe(md);
  });

  it("cannot put source into the file through ProseMirror's own slice data", () => {
    const context = JSON.stringify(["blockquote", null, "paragraph", { markdownHtml: true }]);
    const html = `<span data-pm-slice='0 0 ${context}'>&lt;script&gt;x&lt;/script&gt;</span>`;
    expect(pasted({ html })).toBe("> \\<script>x\\</script>\n");
  });

  it("cannot put source into the file", () => {
    const md = pasted({
      html: `<p data-markdown-html="" data-markdown-raw="">&lt;script&gt;x&lt;/script&gt;</p><p><span class="tandem-raw-md">&lt;img onerror=x&gt;</span></p>`,
    });
    expect(md).toBe("\\<script>x\\</script>\n\n\\<img onerror=x>\n");
  });

  it("turns an image whose address may not load into its description", () => {
    expect(pasted({ html: `<p>a</p><img src="javascript:x" alt="pic"><p>b</p>` })).toBe(
      "a\n\npic\n\nb\n",
    );
  });
});

describe("VS Code", () => {
  const from = (mode: unknown, text: string): Clip => ({
    text,
    html: `<div style="white-space: pre;"><div><span>${text}</span></div></div>`,
    other: { "vscode-editor-data": typeof mode === "string" ? JSON.stringify({ mode }) : "{" },
  });

  it("makes a code block of several lines of code", () => {
    expect(pasted(from("python", "a = 1\nb = 2"))).toBe("```python\na = 1\nb = 2\n```\n");
  });

  it("puts one name into the sentence", () => {
    const editor = editorFor("md", "<p>call  now</p>");
    caretAt(editor, 6);
    paste(editor, from("python", "foo"));
    expect(saved(editor)).toBe("call foo now\n");
  });

  it("puts a few spaces in as they are", () => {
    const editor = editorFor("md", "<p>ab</p>");
    caretAt(editor, 2);
    paste(editor, from("python", "  "));
    expect(editor.state.doc.textContent).toBe("a  b");
  });

  it("reads Markdown as Markdown, and unreadable data as text", () => {
    expect(pasted(from("markdown", "# T"))).toBe("# T\n");
    expect(pasted(from(null, "plain words"))).toBe("plain words\n");
  });
});

describe("a paste takes time in proportion to its length", () => {
  // The same paste, four times as long, may take four times the time and some more.
  // A quadratic pass would take sixteen.
  const cases: [string, (n: number) => Clip][] = [
    ["line breaks", (n) => ({ html: `<div>${"a<br>b<br><br>".repeat(n)}</div>` })],
    [
      "a Word list",
      (n) => ({
        html: `<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>·</span>x</p>`.repeat(
          n,
        ),
      }),
    ],
    ["many small images", (n) => ({ html: `<p>${"<img src=x.png> ".repeat(n * 4)}t</p>` })],
    [
      "a formula full of spaces",
      (n) => ({
        html: `<span class="katex"><annotation encoding="application/x-tex">a${" ".repeat(n * 400)}b\nc</annotation></span>`,
      }),
    ],
    [
      "ever deeper Word lists",
      (n) => ({
        html: Array.from(
          { length: n },
          (_, i) => `<p style='mso-list:l0 level${i + 1} lfo1'>x</p>`,
        ).join(""),
      }),
    ],
    ["wrapped text", (n) => ({ text: `${WRAPPED}\n\n`.repeat(n) })],
    ["Markdown", (n) => ({ text: "- a *b*\n  - c\n\n".repeat(n) })],
  ];
  it.each(cases)("%s", (_name, make) => {
    const time = (n: number): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 2; i++) {
        const editor = editorOn("x\n");
        const { html, text } = make(n);
        const t0 = performance.now();
        if (html) editor.view.pasteHTML(html);
        else editor.view.pasteText(text ?? "");
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    time(20);
    const ratio = () => time(400) / Math.max(time(100), 5);
    // Measured again before it fails: a busy machine can slow one of the two
    // sizes, while a quadratic pass is over the limit every time.
    let least = ratio();
    for (let i = 0; i < 3 && least >= 12; i++) least = Math.min(least, ratio());
    expect(least).toBeLessThan(12);
  });
});
