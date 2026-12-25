/**
 * What real programs put on the clipboard, and what a `.md` file holds after a
 * paste. Read by the unit test (`tests/client/paste-apps.test.ts`) and, in a real
 * browser with the file saved, by `tests/e2e/clipboard.spec.ts`.
 */
export interface ClipboardPayload {
  name: string;
  html?: string;
  text?: string;
  /** Other flavors, by type. */
  other?: Record<string, string>;
  /** The document pasted into, and the caret in it (its end when absent). */
  into?: string;
  at?: number;
  /** The saved file. */
  md: string;
}

const gd = (s: string) =>
  `<meta charset='utf-8'><meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1f2e3d4c-7fff-aaaa-bbbb-0123456789ab">${s}</b>`;
const gs = (t: string, extra = "") =>
  `<span style="font-size:11pt;font-family:Arial,sans-serif;color:#000000;background-color:transparent;font-weight:400;font-style:normal;font-variant:normal;text-decoration:none;vertical-align:baseline;white-space:pre;white-space:pre-wrap;${extra}">${t}</span>`;
const gp = (inner: string) =>
  `<p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;">${inner}</p>`;
const gli = (inner: string, lvl = 1) =>
  `<li dir="ltr" style="list-style-type:disc;font-size:11pt;font-family:Arial,sans-serif;color:#000000;white-space:pre;" aria-level="${lvl}"><p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;" role="presentation">${inner}</p></li>`;
const word = (body: string) =>
  `<html xmlns:v="urn:schemas-microsoft-com:vml"\r\nxmlns:o="urn:schemas-microsoft-com:office:office"\r\nxmlns:w="urn:schemas-microsoft-com:office:word"\r\nxmlns="http://www.w3.org/TR/REC-html40">\r\n\r\n<head>\r\n<meta http-equiv=Content-Type content="text/html; charset=utf-8">\r\n<meta name=Generator content="Microsoft Word 15">\r\n<!--[if gte mso 9]><xml>\r\n <w:WordDocument>\r\n  <w:View>Normal</w:View>\r\n </w:WordDocument>\r\n</xml><![endif]-->\r\n<style>\r\n<!--\r\n p.MsoNormal {margin:0in; font-size:12.0pt;}\r\n@list l0 {mso-list-id:1;}\r\n-->\r\n</style>\r\n</head>\r\n\r\n<body lang=EN-US style='tab-interval:.5in;word-wrap:break-word'>\r\n<!--StartFragment-->\r\n\r\n${body}\r\n\r\n<!--EndFragment-->\r\n</body>\r\n\r\n</html>`;
const wli = (t: string, pos: string, lvl = 1, mark = "·", lfo = "l0") =>
  `<p class=MsoListParagraphCxSp${pos} style='margin-left:${lvl * 0.5}in;mso-add-space:auto;text-indent:-.25in;mso-list:${lfo} level${lvl} lfo1'><![if !supportLists]><span\r\nstyle='font-family:Symbol;mso-fareast-font-family:Symbol;mso-bidi-font-family:\r\nSymbol'><span style='mso-list:Ignore'>${mark}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;\r\n</span></span></span><![endif]>${t}<o:p></o:p></p>`;

export const CLIPBOARD_PAYLOADS: ClipboardPayload[] = [
  {
    name: "gdocs basic",
    html: gd(
      `<h1 dir="ltr" style="line-height:1.38;margin-top:20pt;">${gs("Report title")}</h1>` +
        gp(
          gs("Plain, ") +
            gs("bold", "font-weight:700;") +
            gs(" and ") +
            gs("italic", "font-style:italic;") +
            gs(" and ") +
            gs("struck", "text-decoration:line-through;") +
            gs(" and ") +
            gs("both", "font-weight:700;font-style:italic;") +
            gs("."),
        ) +
        "<br />" +
        gp(
          gs("Second paragraph with ") +
            `<a href="https://example.com/" style="text-decoration:none;">${gs("a link", "text-decoration:underline;color:#1155cc;")}</a>` +
            gs("."),
        ) +
        "<br />" +
        `<ul style="margin-top:0;margin-bottom:0;padding-inline-start:48px;">${gli(gs("One"))}${gli(gs("Two"))}<ul style="margin-top:0;">${gli(gs("Nested"), 2)}</ul>${gli(gs("Three"))}</ul>` +
        gp(gs("After list")),
    ),
    text: "Report title\nPlain",
    md: "# Report title\n\nPlain, **bold** and *italic* and ~~struck~~ and ***both***.\n\nSecond paragraph with [a link](https://example.com/).\n\n- One\n- Two\n  - Nested\n- Three\n\nAfter list\n",
  },
  {
    name: "gdocs shift-enter and trailing br",
    html:
      gd(gp(gs("Line one") + gs("<br>") + gs("Line two"))) +
      `<br class="Apple-interchange-newline">`,
    md: "Line one\\\nLine two\n",
  },
  {
    name: "gdocs breaks beside pictures",
    html: gd(
      gp(
        gs("Before ") +
          gs("<br>") +
          gs("<br>") +
          gs(
            '<span style="border:none;display:inline-block;"><img src="https://x.test/a.png" alt="A" /></span>',
          ) +
          gs("<br>") +
          gs("<br>") +
          gs("After"),
      ) + gp(gs("<br>") + gs('<img src="https://x.test/b.png" alt="B" />') + gs("Caption<br>")),
    ),
    md: "Before\n\n![A](https://x.test/a.png)\n\nAfter\n\n![B](https://x.test/b.png)\n\nCaption\n",
  },
  {
    name: "gdocs picture in a list item",
    html: gd(
      `<ol start="5">${gli(gs("One ") + gs("<br />") + gs("<br />") + gs('<img src="https://x.test/a.png" alt="A" />') + gs("<br />") + gs("Two") + gs("<br />") + gs("<br />") + gs("Three "))}</ol>`,
    ),
    md: "5. One\n\n   ![A](https://x.test/a.png)\n\n   Two\\\n   Three\n",
  },
  {
    name: "gdocs bullets below a checklist item",
    html: gd(
      `<ul><li dir="ltr" role="checkbox" aria-checked="true" aria-level="1"><img src="data:image/png;base64,iVBORw0KGgo=" alt="checked" aria-roledescription="checkbox" />${gp(gs("Done"))}</li></ul>` +
        `<ul>${gli(gs("Below"), 2)}<ul>${gli(gs("Deeper"), 3)}</ul></ul>` +
        `<ul><li dir="ltr" role="checkbox" aria-checked="false" aria-level="1"><img src="data:image/png;base64,iVBORw0KGgo=" alt="unchecked" aria-roledescription="checkbox" />${gp(gs("Todo"))}</li></ul>`,
    ),
    md: "- [x] Done\n  - Below\n    - Deeper\n- [ ] Todo\n",
  },
  {
    name: "gdocs blank lines between a checklist and its bullets",
    html: gd(
      `<ul><li dir="ltr" role="checkbox" aria-checked="false" aria-level="1"><img src="data:image/png;base64,iVBORw0KGgo=" alt="unchecked" aria-roledescription="checkbox" />${gp(gs("Task"))}</li></ul><br />` +
        `<ul>${gli(gs("Below"), 2)}</ul><br /><br /><ul>${gli(gs("Also below"), 2)}</ul><br />` +
        `<ul><li dir="ltr" role="checkbox" aria-checked="true" aria-level="1"><img src="data:image/png;base64,iVBORw0KGgo=" alt="checked" aria-roledescription="checkbox" />${gp(gs("Next"))}</li></ul><br />${gp(gs("End"))}`,
    ),
    md: "- [ ] Task\n  - Below\n  - Also below\n- [x] Next\n\nEnd\n",
  },
  {
    name: "gdocs separate lists copied from below other items",
    html: gd(
      `<ul>${gli(gs("One"), 2)}</ul><br /><ol>${gli(gs("Two"), 2)}</ol><ul>${gli(gs("Three"), 3)}</ul>`,
    ),
    md: "- One\n\n1. Two\n   - Three\n",
  },
  {
    name: "break beside a picture that can't be kept",
    html: `<p>One<br><img src="cid:part1.x" alt="">Two</p>`,
    md: "One\n\nTwo\n",
  },
  {
    name: "picture element and empty marks beside a picture",
    html: `<p>one<br><span></span><picture><source srcset="x"><img src="https://x.test/a.png" alt="A"></picture><b> </b><br>two</p>`,
    md: "one\n\n![A](https://x.test/a.png)\n\ntwo\n",
  },
  {
    name: "the language in the words before a code block",
    html: `<ul><li>Run it in <code>bash</code>:<pre><code class="language-bash">ls</code></pre></li></ul><div>See <a href="https://sql.test">SQL</a><pre class="lang-sql">select 1</pre></div><div><ul><li>js</li></ul><pre class="language-js">a</pre></div>`,
    md: "- Run it in `bash`:\n  ```bash\n  ls\n  ```\n\nSee [SQL](https://sql.test)\n\n```sql\nselect 1\n```\n\n- js\n\n```js\na\n```\n",
  },
  {
    name: "gdocs numbers after bullets below an item",
    html: gd(
      `<ol>${gli(gs("Step 1"))}</ol><ul>${gli(gs("note"), 2)}</ul><ol start="2">${gli(gs("Step 2"))}</ol><ul>${gli(gs("note"), 2)}</ul><ol start="10">${gli(gs("Step 10"))}</ol>`,
    ),
    md: "1. Step 1\n   - note\n2. Step 2\n   - note\n\n10) Step 10\n",
  },
  {
    name: "lists with a level that isn't a number",
    html: `<ul><li aria-level="1">A</li></ul><ul><li aria-level="abc">B</li></ul>`,
    md: "- A\n\n* B\n",
  },
  {
    name: "mdn code block",
    html: `<div class="code-example"><div class="example-header"><span class="language-name">js</span><mdn-copy-button><mdn-button><button><span><slot>Copy</slot></span></button></mdn-button></mdn-copy-button></div><pre class="brush: js notranslate"><code>const a = 1;\n</code></pre></div>`,
    md: "```js\nconst a = 1;\n```\n",
  },
  {
    name: "gdocs table",
    html: gd(
      `<div dir="ltr" style="margin-left:0pt;" align="left"><table style="border:none;border-collapse:collapse;"><colgroup><col width="312" /><col width="312" /></colgroup><tbody><tr style="height:0pt"><td style="border:solid #000 1pt;">${gp(gs("Name", "font-weight:700;"))}</td><td>${gp(gs("Qty"))}</td></tr><tr><td>${gp(gs("Apple"))}</td><td>${gp(gs("3"))}</td></tr></tbody></table></div>`,
    ),
    md: "| Name | Qty |\n| - | - |\n| Apple | 3 |\n",
  },
  {
    name: "gdocs checklist",
    html: gd(
      `<ul style="margin-top:0;"><li dir="ltr" role="checkbox" aria-checked="true" style="list-style-type:none;" aria-level="1"><img src="data:image/png;base64,iVBORw0KGgo=" width="17.6px" height="17.6px" alt="checked" aria-roledescription="checkbox" style="margin-right:3px;" />${gp(gs("Done"))}</li><li dir="ltr" role="checkbox" aria-checked="false" style="list-style-type:none;" aria-level="1"><img src="data:image/png;base64,iVBORw0KGgo=" width="17.6px" height="17.6px" alt="unchecked" aria-roledescription="checkbox" />${gp(gs("Todo"))}</li></ul>`,
    ),
    md: "- [x] Done\n- [ ] Todo\n",
  },
  {
    name: "word basic",
    html: word(
      `<h1>Quarterly report<o:p></o:p></h1>\r\n\r\n<p class=MsoNormal>This is a paragraph with <b>bold</b>, <i>italic</i> and <u>under</u> text that\r\nwraps in the source over two lines.<o:p></o:p></p>\r\n\r\n<p class=MsoNormal><o:p>&nbsp;</o:p></p>\r\n\r\n<p class=MsoNormal>Second paragraph.<span style='mso-spacerun:yes'>  </span>Two spaces.<o:p></o:p></p>`,
    ),
    md: "# Quarterly report\n\nThis is a paragraph with **bold**, *italic* and under text that wraps in the source over two lines.\n\nSecond paragraph. Two spaces.\n",
  },
  {
    name: "word bullets",
    html: word(
      `<p class=MsoNormal>Intro<o:p></o:p></p>\r\n\r\n` +
        wli("First", "First") +
        "\r\n\r\n" +
        wli("Sub", "Middle", 2, "o") +
        "\r\n\r\n" +
        wli("Second with <b>bold</b>", "Middle") +
        "\r\n\r\n" +
        wli("Third", "Last") +
        `\r\n\r\n<p class=MsoNormal>After<o:p></o:p></p>`,
    ),
    md: "Intro\n\n- First\n  - Sub\n- Second with **bold**\n- Third\n\nAfter\n",
  },
  {
    name: "word numbers",
    html: word(
      wli("First", "First", 1, "1.", "l1") +
        "\r\n\r\n" +
        wli("Inner", "Middle", 2, "a.", "l1") +
        "\r\n\r\n" +
        wli("Second", "Last", 1, "2.", "l1"),
    ),
    md: "1. First\n   1. Inner\n2. Second\n",
  },
  {
    name: "word table",
    html: word(
      `<table class=MsoTableGrid border=1 cellspacing=0 cellpadding=0\r\n style='border-collapse:collapse;border:none'>\r\n <tr style='mso-yfti-irow:0;mso-yfti-firstrow:yes'>\r\n  <td width=312 valign=top style='width:233.75pt'>\r\n  <p class=MsoNormal><b>Name<o:p></o:p></b></p>\r\n  </td>\r\n  <td width=312 valign=top>\r\n  <p class=MsoNormal>Qty<o:p></o:p></p>\r\n  </td>\r\n </tr>\r\n <tr>\r\n  <td width=312>\r\n  <p class=MsoNormal>Apple<o:p></o:p></p>\r\n  </td>\r\n  <td>\r\n  <p class=MsoNormal>3<o:p></o:p></p>\r\n  </td>\r\n </tr>\r\n</table>`,
    ),
    md: "| Name | Qty |\n| - | - |\n| Apple | 3 |\n",
  },
  {
    name: "word online list",
    html: `<div class="OutlineElement Ltr"><p class="Paragraph" paraid="1"><span data-contrast="auto" class="TextRun"><span class="NormalTextRun">Intro</span></span><span class="EOP" data-ccp-props="{}">&nbsp;</span></p></div><div class="ListContainerWrapper"><ul class="BulletListStyle1" role="list"><li data-leveltext="" data-aria-level="1" role="listitem" class="OutlineElement"><p class="Paragraph"><span class="TextRun"><span>One</span></span><span class="EOP">&nbsp;</span></p></li></ul></div><div class="ListContainerWrapper"><ul class="BulletListStyle1" role="list"><li data-aria-level="1" role="listitem"><p class="Paragraph"><span class="TextRun"><span>Two</span></span><span class="EOP">&nbsp;</span></p></li></ul></div>`,
    md: "Intro\n\n- One\n- Two\n",
  },
  {
    name: "excel",
    html: `<html xmlns:x="urn:schemas-microsoft-com:office:excel">\r\n<head><style>\r\n<!--table\r\n\t{mso-displayed-decimal-separator:"\\.";}\r\n-->\r\n</style></head>\r\n<body link="#0563C1">\r\n<table border=0 cellpadding=0 cellspacing=0 width=128 style='border-collapse:collapse;width:96pt'>\r\n<!--StartFragment-->\r\n <col width=64 span=2 style='width:48pt'>\r\n <tr height=20 style='height:15.0pt'>\r\n  <td height=20 class=xl65 width=64 style='height:15.0pt;width:48pt'>Name</td>\r\n  <td width=64 style='width:48pt'>Qty</td>\r\n </tr>\r\n <tr height=20>\r\n  <td height=20>Apple</td>\r\n  <td align=right>3</td>\r\n </tr>\r\n <tr height=20>\r\n  <td height=20></td>\r\n  <td align=right>4</td>\r\n </tr>\r\n<!--EndFragment-->\r\n</table>\r\n</body>\r\n</html>`,
    text: "Name\tQty\r\nApple\t3\r\n\t4\r\n",
    md: "| Name | Qty |\n| - | -: |\n| Apple | 3 |\n| | 4 |\n",
  },
  { name: "tsv only", text: "Name\tQty\r\nApple\t3\r\n", md: "Name\tQty\n\nApple\t3\n" },
  {
    name: "gmail",
    html: `<div dir="ltr">Hi Sam,<div><br></div><div>Here is the plan:</div><div><ul><li>One</li><li>Two</li></ul><div>Thanks,</div><div>Alex</div></div></div>`,
    md: "Hi Sam,\n\nHere is the plan:\n\n- One\n- Two\n\nThanks,\n\nAlex\n",
  },
  {
    name: "gmail quote br",
    html: `<div>First line<br>Second line<br><br>New para<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex">Quoted text<br>more</blockquote>`,
    md: "First line\\\nSecond line\n\nNew para\n\n> Quoted text\\\n> more\n",
  },
  {
    name: "outlook",
    html: word(
      `<p class=MsoNormal><span style='font-size:11.0pt;font-family:"Calibri",sans-serif'>Hi Sam,<o:p></o:p></span></p>\r\n<p class=MsoNormal><span style='font-size:11.0pt'><o:p>&nbsp;</o:p></span></p>\r\n<p class=MsoNormal><span style='font-size:11.0pt'>Body text.<o:p></o:p></span></p>`,
    ),
    md: "Hi Sam,\n\nBody text.\n",
  },
  {
    name: "chrome web article",
    html: `<meta charset='utf-8'><h2 style="box-sizing: border-box; font-weight: 600;">Install<a class="anchor" href="https://x.test/#install" aria-hidden="true"><svg></svg></a></h2><p style="font-weight: 400;">Run <code style="font-size:85%">npm install</code> then:</p><div class="highlight" style="position:relative"><pre style="white-space:pre"><span class="pl-s">npm</span> install\nnpm test</pre></div><ul style="font-weight:400"><li>Loose <strong style="font-weight:600">bold</strong></li><li><p>Para item</p></li></ul><p><img src="https://x.test/a.png" alt="Pic"></p>`,
    md: "## Install\n\nRun `npm install` then:\n\n```\nnpm install\nnpm test\n```\n\n- Loose **bold**\n- Para item\n\n![Pic](https://x.test/a.png)\n",
  },
  {
    name: "chrome inline fragment with body weight",
    html: `<meta charset='utf-8'><span style="color: rgb(31, 35, 40); font-weight: 400; display: inline !important; float: none;">just a phrase</span>`,
    text: "just a phrase",
    into: "<p>aa <strong>zz</strong> </p>",
    md: "aa **zz** just a phrase\n",
  },
  {
    name: "claude/chatgpt web",
    html: `<meta charset='utf-8'><p data-start="0" data-end="5">Here is a list:</p><ol data-start="1"><li data-start="2"><p data-start="3"><strong data-start="1">One</strong> – first</p></li><li><p>Two</p><ul><li><p>deep</p></li></ul></li></ol><hr><pre class="overflow-visible!"><div class="contain-inline-size"><div class="flex items-center">python</div><div class="sticky"><button>Copy code</button></div><div class="overflow-y-auto p-4" dir="ltr"><code class="whitespace-pre! language-python"><span><span class="hljs-keyword">def</span> f():\n    return 1\n</span></code></div></div></pre><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>`,
    md: "Here is a list:\n\n1. **One** – first\n2. Two\n   - deep\n\n---\n\n```python\ndef f():\n    return 1\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n",
  },
  {
    name: "vscode markdown",
    html: `<meta charset='utf-8'><div style="color: #cccccc;background-color: #1f1f1f;font-family: Consolas, 'Courier New', monospace;font-weight: normal;font-size: 14px;line-height: 19px;white-space: pre;"><div><span style="color: #569cd6;font-weight: bold;"># Title</span></div><br><div><span style="color: #cccccc;">Some </span><span style="color: #569cd6;font-weight: bold;">**bold**</span><span style="color: #cccccc;"> text</span></div><div><span style="color:#6796e6;">-</span><span> item</span></div></div>`,
    text: "# Title\n\nSome **bold** text\n- item",
    other: {
      "vscode-editor-data": JSON.stringify({
        version: 1,
        isFromEmptySelection: false,
        multicursorText: null,
        mode: "markdown",
      }),
    },
    md: "# Title\n\nSome **bold** text\n\n- item\n",
  },
  {
    name: "vscode plaintext",
    html: `<meta charset='utf-8'><div style="white-space: pre;"><div>hello</div><div>world</div></div>`,
    text: "hello\nworld",
    other: { "vscode-editor-data": JSON.stringify({ version: 1, mode: "plaintext" }) },
    md: "hello\n\nworld\n",
  },
  {
    name: "vscode python",
    html: `<meta charset='utf-8'><div style="font-family: Consolas;white-space: pre;"><div><span>def f():</span></div><div><span>    return 1</span></div></div>`,
    text: "def f():\n    return 1",
    other: { "vscode-editor-data": JSON.stringify({ version: 1, mode: "python" }) },
    md: "```python\ndef f():\n    return 1\n```\n",
  },
  {
    name: "vscode one word python mid-sentence",
    html: `<div style="white-space: pre;"><div><span>foo_bar</span></div></div>`,
    text: "foo_bar",
    other: { "vscode-editor-data": JSON.stringify({ version: 1, mode: "python" }) },
    into: "<p>call  now</p>",
    at: 6,
    md: "call foo_bar now\n",
  },
  {
    name: "jetbrains",
    html: `<html><head><meta http-equiv="content-type" content="text/html; charset=UTF-8"></head><body><pre style="background-color:#2b2b2b;color:#a9b7c6;font-family:'JetBrains Mono',monospace;font-size:9.8pt;"><span style="color:#cc7832;">def </span>f():<br>    <span>return </span>1</pre></body></html>`,
    text: "def f():\n    return 1",
    md: "```\ndef f():\n    return 1\n```\n",
  },
  {
    name: "text paragraphs",
    text: "First paragraph.\n\nSecond paragraph.\n\n\nThird.",
    md: "First paragraph.\n\nSecond paragraph.\n\nThird.\n",
  },
  {
    name: "text address",
    text: "Robin K\r\n12 Main St\r\nNewark NJ\r\n\r\nDear Sir,\r\nthanks.",
    md: "Robin K\\\n12 Main St\\\nNewark NJ\n\nDear Sir,\\\nthanks.\n",
  },
  {
    name: "text lines inline marker",
    text: "Line one\nLine *two* here\nLine three",
    md: "Line one\n\nLine *two* here\n\nLine three\n",
  },
  {
    name: "text hard-wrapped md",
    text: "# Title\n\nThis is a paragraph that was\nwrapped by hand **here** and\ncontinues.\n\n- item one\n  continued\n- item two",
    md: "# Title\n\nThis is a paragraph that was\nwrapped by hand **here** and\ncontinues.\n\n- item one\n  continued\n- item two\n",
  },
  {
    name: "text tasks",
    text: "- [ ] todo\n- [x] done\n- plain",
    md: "- [ ] todo\n- [x] done\n- plain\n",
  },
  { name: "text loose list", text: "- a\n\n- b\n\n- c", md: "- a\n\n- b\n\n- c\n" },
  {
    name: "text nested list and quote",
    text: "1. one\n   - sub\n2. two\n\n> quote\n> more\n\nLine with break  \nnext\\\nlast",
    md: "1. one\n   - sub\n2. two\n\n> quote\n> more\n\nLine with break\\\nnext\\\nlast\n",
  },
  {
    name: "text md refs and html",
    text: "See [a][1] and note[^1].\n\n<details>\n<summary>S</summary>\nx\n</details>\n\n[1]: https://x.test\n[^1]: Note text\n\n**end** <br> x",
    md: "See [a](https://x.test) and note[^1].\n\n\\<details>\\\n\\<summary>S\\</summary>\\\nx\\\n\\</details>\n\n\\[^1]: Note text\n\n**end** <br> x\n",
  },
  {
    name: "text md table aligned",
    text: "| A | B |\n|:--|--:|\n| 1 | 2 |\n\nInline ![pic](https://x.test/a.png) image",
    md: "| A | B |\n| :- | -: |\n| 1 | 2 |\n\nInline ![pic](https://x.test/a.png) image\n",
  },
  {
    name: "text indented code",
    text: "def f():\n    return 1\n\n    # c\n",
    md: "def f():\\\n&#x20;   return 1\n\n&#x20;   \\# c\n",
  },
  {
    name: "text of a list and paragraphs from a word processor",
    text: "  First one.\r\n\r\nThe tools.\r\n    • Spade\r\n        ◦ Beans\r\nThe order.\r\n    1. Dig",
    md: "First one.\n\nThe tools.\\\n• Spade\\\n◦ Beans\\\nThe order.\\\n1\\. Dig\n",
  },
  {
    name: "text with spaces at its ends mid-sentence",
    text: " two \nthree  \n\n  four ",
    into: "<p>abcd</p>",
    at: 3,
    md: "ab two\\\nthree\n\nfour cd\n",
  },
  {
    name: "text trailing newline mid",
    text: "word\n",
    into: "<p>ab cd</p>",
    at: 4,
    md: "ab wordcd\n",
  },
  {
    name: "text asterisk math prose",
    text: "Use 2*3*4 and foo_bar_baz and $5 to $6",
    md: "Use 2\\*3\\*4 and foo_bar_baz and $5 to $6\n",
  },
  {
    name: "html partial bold mid",
    html: `<b>bold</b>`,
    text: "bold",
    into: "<p>ab cd</p>",
    at: 4,
    md: "ab **bold**cd\n",
  },
  {
    name: "html p mid",
    html: `<p>mid</p>`,
    text: "mid",
    into: "<p>ab cd</p>",
    at: 4,
    md: "ab midcd\n",
  },
  {
    name: "html list into list",
    html: `<ul><li>n1</li><li>n2</li></ul>`,
    text: "n1\nn2",
    into: "<ul><li><p>one</p></li><li><p></p></li></ul>",
    md: "- one\n- n1\n- n2\n",
  },
  {
    name: "html div soup",
    html: `<div><div>A</div><div>B</div><div><br></div><div>C</div></div>`,
    md: "A\n\nB\n\nC\n",
  },
  {
    name: "html inline checkbox list (github)",
    html: `<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled> todo</li><li class="task-list-item"><input type="checkbox" checked disabled> done</li></ul>`,
    md: "- [ ] todo\n- [x] done\n",
  },
  {
    name: "html dl and figure",
    html: `<dl><dt>Term</dt><dd>Def</dd></dl><figure><img src="https://x.test/a.png" alt="A"><figcaption>Cap</figcaption></figure>`,
    md: "Term\n\nDef\n\n![A](https://x.test/a.png)\n\nCap\n",
  },
  {
    name: "html inline image in p",
    html: `<p>before <img src="https://x.test/a.png" alt="A"> after</p>`,
    md: "before\n\n![A](https://x.test/a.png)\n\nafter\n",
  },
  {
    name: "html span italic css",
    html: `<p><span style="font-style:italic">it</span> <span style="font-weight:bold">b</span> <span style="text-decoration:line-through">s</span> <span style="font-weight:normal">n</span></p>`,
    md: "*it* **b** ~~s~~ n\n",
  },
  { name: "html code nbsp", html: `<p>a&nbsp;b &nbsp;c</p>`, md: "a b  c\n" },
  { name: "html ol start", html: `<ol start="3"><li>c</li><li>d</li></ol>`, md: "3. c\n4. d\n" },
  {
    name: "slack",
    html: `<meta charset='utf-8'><span style="color: rgb(29, 28, 29);">First line</span><br style="box-sizing: inherit;"><span style="color: rgb(29, 28, 29);">second line</span><span aria-label="" class="c-mrkdwn__br" data-stringify-type="paragraph-break" style="display: block; height: 8px;"></span><span>new para</span>`,
    md: "First line\\\nsecond line\n\nnew para\n",
  },
  {
    name: "libreoffice",
    html: `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.0 Transitional//EN">\n<html>\n<head>\n<style type="text/css">p { margin-bottom: 0.1in }</style>\n</head>\n<body lang="en-US" dir="ltr"><h1 class="western">Title</h1>\n<p style="margin-bottom: 0in">Text that is\nwrapped <b>bold</b></p>\n<p style="margin-bottom: 0in"><br/>\n\n</p>\n<ul>\n\t<li><p style="margin-bottom: 0in">One</p></li>\n\t<li><p>Two</p></li>\n</ul>\n</body>\n</html>`,
    md: "# Title\n\nText that is wrapped **bold**\n\n- One\n- Two\n",
  },
  {
    name: "terminal",
    text: "$ npm test\n  PASS  a.test.ts\n  FAIL  b.test.ts\n\nTests: 1 failed",
    md: "$ npm test\\\n&#x20; PASS  a.test.ts\\\n&#x20; FAIL  b.test.ts\n\nTests: 1 failed\n",
  },
];
