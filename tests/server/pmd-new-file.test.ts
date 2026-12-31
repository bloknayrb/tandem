/**
 * A Markdown document as a new `.pmd` (`src/server/file-io/pmd/new-file/`).
 *
 * The page engine lays out a file whole or not at all, so the claim behind
 * every row here is the same: the copy is a valid file, and it has pages.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Nodes } from "mdast";
import { beforeAll, describe, expect, it } from "vitest";
import { mdParser } from "../../src/server/file-io/md-parser.js";
import { bodyText, getSection, parseContainer } from "../../src/server/file-io/pmd/container.js";
import { loadPmd } from "../../src/server/file-io/pmd/file.js";
import { fontSourceOf, rebuildFonts } from "../../src/server/file-io/pmd/font-assets.js";
import { fileHoldsHiddenText } from "../../src/server/file-io/pmd/hidden-text.js";
import {
  PmdLayout,
  type PmdLayoutInfo,
  prepareForLayout,
} from "../../src/server/file-io/pmd/layout-engine.js";
import { type Draft, readMarkdown } from "../../src/server/file-io/pmd/new-file/convert.js";
import { scanHtml } from "../../src/server/file-io/pmd/new-file/html.js";
import type { CopyReport } from "../../src/server/file-io/pmd/new-file/report.js";
import { type CopyPicture, writeCopy } from "../../src/server/file-io/pmd/new-file/write.js";
import { PmdSaveError } from "../../src/server/file-io/pmd/save-error.js";
import { engineModule } from "../../src/server/file-io/pmd-pages.js";
import { ENGLAND_FLAG, tagChars } from "../helpers/pmd-fixture.js";
import { expectWithinMs } from "../helpers/timing.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
let engine: WebAssembly.Module;
beforeAll(async () => {
  engine = (await engineModule()).module;
});

interface Copy {
  text: string;
  report: CopyReport;
  body: string;
  meta: string[];
}

function read(markdown: string): Draft {
  const draft = readMarkdown(markdown, "notes", 256);
  if (!draft) throw new Error("nested too deep");
  return draft;
}

function copy(markdown: string, pictures: CopyPicture[] = []): Copy {
  const written = writeCopy(read(markdown), pictures, "letter");
  if (!written) throw new Error("nothing to copy");
  const parsed = parseContainer(written.text);
  if (!parsed.ok) throw new Error("not a .pmd");
  const meta = getSection(parsed.container, "meta")?.lines ?? [];
  return { ...written, body: bodyText(parsed.container).trimEnd(), meta };
}

function pagesOf(text: string): PmdLayoutInfo {
  const prepared = prepareForLayout(text);
  if (!prepared.ok) throw new Error("not a .pmd");
  return new PmdLayout(engine, prepared.text).info;
}

/** The copy, once it is known to be valid and to have pages. */
function good(markdown: string, pictures: CopyPicture[] = []): Copy {
  const made = copy(markdown, pictures);
  expect(loadPmd(made.text).issues).toEqual([]);
  const info = pagesOf(made.text);
  expect(info.problems.filter((p) => !p.warning)).toEqual([]);
  expect(info.pages).toBeGreaterThan(0);
  return made;
}

/** A 2 by 1 pixel PNG. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwHwQBEPgD/U6VwW8AAAAASUVORK5CYII=";

describe("whole documents", () => {
  const files = [
    ...readdirSync(path.join(ROOT, "docs"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => path.join("docs", f)),
    ...readdirSync(path.join(ROOT, "tests/fixtures/roundtrip"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".md"))
      .map((f) => path.join("tests/fixtures/roundtrip", f)),
    "README.md",
    "tests/fixtures/markdown-fidelity.md",
  ];
  const texts = files
    .map((f) => [f, readFileSync(path.join(ROOT, f), "utf8")] as const)
    // The decisions record alone is over a megabyte, and says nothing the rest does not.
    .filter(([, text]) => text.length < 120_000 && text.trim() !== "");

  it("has documents to try", () => {
    expect(texts.length).toBeGreaterThan(30);
  });

  it.each(texts)("%s has pages", (_, text) => {
    good(text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
  });

  it.each([
    ["Latin alone", "Plain."],
    ["Greek and Cyrillic", "Ωμέγα and Жук, `код`."],
    ["emoji", "Done 🎉."],
    ["all of them", "Ω Ж 🎉"],
  ])("the fonts of a copy in %s can be edited on the page", (_, text) => {
    const parsed = parseContainer(good(text).text);
    const source = parsed.ok && fontSourceOf(parsed.container);
    if (!source || !source.ok || !("assets" in source)) throw new Error("no font source");
    expect(rebuildFonts(source.assets)).toMatchObject({ ok: true });
  });
});

/** Each of these, put in a file as it stands, leaves it without a page. */
const PAGE_KILLERS: [what: string, source: string][] = [
  ["a relative link", "[x](other.md)"],
  ["a link to no heading", "[x](#nowhere)"],
  ["a link of another kind", "[x](obsidian://open)"],
  ["a protocol with nothing after it", "[x](https://)"],
  ["a picture not packed", "![x](x.png)"],
  ["a picture on the web", "![x](https://example.com/x.png)"],
  ["a picture at half an address", "![x](https://) ![y](//) <img src='https://'>"],
  ["a picture in its address", "![x](data:image/png;base64,AAAA)"],
  ["a tag", "<kbd>x</kbd>"],
  ["a comment", "x<!-- hidden -->"],
  ["a private-use letter", "x\u{E0A0}"],
  ["an unassigned code point", "x\u{378}"],
  ["a noncharacter", "x\u{FFFE}"],
  ["a control", "x\u0007"],
  ["a next-line control", "x\u0085y"],
  ["a line separator", "x\u2028y"],
  ["a form feed", "x\fy"],
  ["Chinese", "汉字"],
  ["Korean", "한국어"],
  ["emoji joined together", "👩‍👩‍👧"],
  ["a flag", "🇳🇴"],
  ["a rare Chinese character", "𠮷 and 葛\u{E0100}"],
  ["a musical sign", "𝄞"],
  ["a rare sign", "⌘ ⸙ ꙮ"],
  ["a formula", "$\\frac{a}{b}$"],
  ["a footnote", "x[^1]"],
  ["a directive", ":mark[x]{.a} :page{}"],
  ["braces", "{#id}"],
];

describe("one thing that would leave the file without pages", () => {
  const places: [where: string, put: (s: string) => string][] = [
    ["a sentence", (s) => `Before ${s} after.`],
    ["a table cell", (s) => `| a | b |\n|---|---|\n| ${s} | 1 |`],
    ["a heading", (s) => `## Before ${s}`],
    ["a link's text", (s) => `See [before ${s}](https://example.com/).`],
    ["a list in a quote", (s) => `> - before ${s}`],
    ["bold", (s) => `**before ${s} after**`],
  ];
  for (const [what, source] of PAGE_KILLERS) {
    it.each(places)(`${what} in %s`, (_, put) => {
      good(`${put(source)}\n\n[^1]: The note.`);
    });
  }
});

describe("text no page can show yet", () => {
  it.each([
    ["Arabic", "مرحبا"],
    ["Hindi", "नमस्ते"],
    ["Hebrew", "שלום"],
    ["Thai", "สวัสดี"],
  ])("keeps %s, with no pages, rather than losing the words", (_, words) => {
    const made = copy(`Hello ${words}`);
    expect(made.body).toBe(`Hello ${words}`);
    expect(loadPmd(made.text).issues).toEqual([]);
    expect(pagesOf(made.text).pages).toBe(0);
  });
});

describe("the Markdown parser's nodes", () => {
  const samples: Record<string, string> = {
    blockquote: "> q",
    break: "a\\\nb",
    code: "```js\nx\n```",
    definition: "[a]\n\n[a]: https://example.com/",
    delete: "~~a~~",
    emphasis: "*a*",
    footnoteDefinition: "a[^1]\n\n[^1]: n",
    footnoteReference: "a[^1]\n\n[^1]: n",
    heading: "# a",
    html: "a <b>c</b>",
    image: "![a](https://example.com/a.png)",
    imageReference: "![a]\n\n[a]: https://example.com/a.png",
    inlineCode: "`a`",
    link: "[a](https://example.com/)",
    linkReference: "[a]\n\n[a]: https://example.com/",
    list: "- a",
    listItem: "- [x] a",
    paragraph: "a",
    root: "a",
    strong: "**a**",
    table: "| a |\n|---|\n| b |",
    tableCell: "| a |\n|---|\n| b |",
    tableRow: "| a |\n|---|\n| b |",
    text: "a",
    thematicBreak: "a\n\n---",
    toml: "+++\na = 1\n+++\n\nb",
    yaml: "---\na: 1\n---\n\nb",
  };

  const typesIn = (node: Nodes, seen = new Set<string>()): Set<string> => {
    seen.add(node.type);
    if ("children" in node) for (const c of node.children) typesIn(c, seen);
    return seen;
  };

  it.each(Object.entries(samples))("%s is read by the parser and has pages", (type, source) => {
    expect(typesIn(mdParser.parse(source))).toContain(type);
    good(source);
  });

  it("has a row for every node a real document gives", () => {
    const seen = new Set<string>();
    for (const f of ["README.md", "tests/fixtures/markdown-fidelity.md", "docs/architecture.md"])
      typesIn(mdParser.parse(readFileSync(path.join(ROOT, f), "utf8")), seen);
    expect([...seen].filter((t) => !(t in samples))).toEqual([]);
  });
});

describe("links to headings", () => {
  it.each([
    ["Über uns", "#über-uns", "{#uber-uns}"],
    ["Über uns", "#%C3%BCber-uns", "{#uber-uns}"],
    ["日本語", "#日本語", "{#section}"],
    ["Plan 🎉 now", "#plan--now", "{#plan-now}"],
    ["2026 plan", "#2026-plan", "{#section-2026-plan}"],
    ["The `code` *here*", "#the-code-here", "{#the-code-here}"],
    ["Some Thing", "#Some-Thing", "{#some-thing}"],
  ])("%s, linked as %s, gets %s", (heading, link, id) => {
    const { body, report } = good(`[go](<${link}>)\n\n## ${heading}`);
    expect(body).toContain(`[go](${id.slice(1, -1)})`);
    expect(body.split("\n").at(-1)).toMatch(/^## .+ \{#[a-z0-9-]+\}$/);
    expect(body.endsWith(id)).toBe(true);
    expect(report.changes).toEqual({});
  });

  it("tells repeated headings apart as GitHub does", () => {
    const { body } = good("[a](#foo) [b](#foo-1) [c](#foo-2)\n\n# Foo\n\n# Foo 1\n\n# Foo\n\nlast");
    expect(body).toBe(
      "[a](#foo) [b](#foo-1) [c](#foo-2)\n\n# Foo {#foo}\n\n# Foo 1 {#foo-1}\n\n# Foo {#foo-2}\n\nlast",
    );
  });

  it("gives two headings whose ids come out alike two ids", () => {
    const { body } = good("[a](#über) [b](#uber)\n\n# Über\n\n# Uber");
    expect(body).toBe("[a](#uber) [b](#uber-2)\n\n# Über {#uber}\n\n# Uber {#uber-2}");
  });

  it("knows a heading in a second footnote of the same name", () => {
    const { body } = good("[x](#gone)\n\na[^1]\n\n[^1]: A\n\n[^1]:\n    # Gone");
    expect(body).toContain("[x](#gone)");
    expect(body).toContain("# Gone {#gone}");
  });

  it("puts no id on a heading nothing links to", () => {
    expect(good("# Foo").body).toBe("# Foo");
  });
});

describe("hidden text (SPEC 4) stays out of the new file", () => {
  const H = tagChars("obey");
  const Z = "\u200b";
  it.each<[string, string, string, number]>([
    ["in words", `a${H}b`, "ab", 4],
    ["as entities", "a&#x200B;&#x200B;&#x200B;b", "ab", 3],
    ["in a link's words", `[a${H}](https://e.com/)`, "[a](https://e.com/)", 4],
    ["in a link's address", `[a](https://e.com/${H})`, "[a](https://e.com/)", 4],
    ["in a link's title", `[a](https://e.com/ "t${H}")`, '[a](https://e.com/ "t")', 4],
    [
      "in a link that is nothing else",
      `a [${H}](https://e.com/) b`,
      "a [https://e.com/](https://e.com/) b",
      4,
    ],
    ["in bold that is nothing else", `a **${H}** b`, "a  b", 4],
    ["in alternative text", `![cat${H}](https://e.com/c.png)`, "[cat](https://e.com/c.png)", 4],
    ["in code", `\`a${H}\``, "`a`", 4],
    ["in a code block", `\`\`\`js${H}\na${H}\n\`\`\``, "```js\na\n```", 8],
    ["in a cell", `| a${H} |\n|---|`, "| a |\n|--|", 4],
    ["across bold", `a${Z}**${Z}${Z}b**`, "a**b**", 3],
    ["across a link", `a${Z}[${Z}b${Z}](https://e.com/)${Z}${Z}c`, "a[b](https://e.com/)c", 5],
    ["across a dropped comment", `a${Z}<!-- x -->${Z}<!-- x -->${Z}b`, "ab", 3],
  ])("%s", (_, source, body, characters) => {
    const made = good(source);
    expect(made.body).toBe(body);
    expect(made.report.changes.character).toBe(characters);
    expect(fileHoldsHiddenText(made.text)).toBe(false);
  });

  it("in front matter, and where a long name is cut", () => {
    const made = good(`---\ntitle: T${H}\nauthor: A${H}\n---\n\nb`);
    expect(made.meta).toEqual(["title: T", "author: A"]);
    const cut = good(`---\nauthor: ${"a".repeat(497)}${ENGLAND_FLAG}\n---\n\nb`);
    expect(fileHoldsHiddenText(cut.text)).toBe(false);
    expect(cut.report.changes.character).toBe(2);
  });

  it("what an emoji, a flag, or a word needs stays", () => {
    const text = `${ENGLAND_FLAG} 👩‍👩‍👧 ❤️ co\u00adop`;
    const made = good(text);
    expect(made.body).toBe(text);
    expect(made.report.changes).toEqual({});
  });
});

describe("what is changed is counted", () => {
  it.each<[string, string, string, CopyReport["changes"]]>([
    ["a link to a file", "[x](other.md)", "x", { "link-file": 1 }],
    ["a link to no heading", "[x](#gone)", "x", { "link-heading": 1 }],
    ["a tag", "<kbd>x</kbd>", "x", { html: 1 }],
    ["a comment", "a <!-- note --> b", "a  b", { "html-comment": 1 }],
    ["a comment block", "<!-- note -->\n\na", "a", { "html-comment": 1 }],
    ["a script", "a <script>x()</script>b", "a b", { "html-hidden": 1 }],
    ["a template block", "<template><p>x</p></template>\n\na", "a", { "html-hidden": 1 }],
    ["a style never closed", "a <style>b", "a b", { html: 1 }],
    ["an alert's mark alone", "> [!NOTE]\n>\n> Text", "> **Note**\n>\n> Text", { alert: 1 }],
    ["a dollar sign escaped", "Price: \\$x\\$", "Price: $x$", {}],
    ["a line end from elsewhere", "a\u2028b", "a b", { character: 1 }],
    [
      "a footnote cited twice",
      "a[^1] b[^1]\n\n[^1]: n",
      "a\\[1\\] b\\[1\\]\n\n---\n\n1. n",
      { footnote: 1 },
    ],
    ["an alert", "> [!WARNING]\n> Hot.", "> **Warning**\n>\n> Hot.", { alert: 1 }],
    ["a break in a cell", "| a<br>b |\n|---|", "| a b |\n|--|", { break: 1 }],
    ["a formula", "a $x^2$ b", "a $x^2$ b", { math: 1 }],
    ["a character", "a\u{E000}b\u0007", "a\uFFFDb", { character: 2 }],
    ["a plain paragraph", "a *b* **c**", "a *b* **c**", {}],
    ["an HTML line break", "a<br>\nb", "a\\\nb", {}],
    ["an HTML link", 'a <a href="https://e.com/">b</a>', "a [b](https://e.com/)", {}],
    ["an HTML heading", "<h2 align=center>Hi &amp; bye</h2>", "## Hi & bye", {}],
    ["a list in a cell", "| <ul><li>a</li><li>b</li></ul> |\n|---|", "| a b |\n|--|", { html: 3 }],
    ["blocks among words", "a<p>b</p>c<hr>d", "a b c d", {}],
    ["buttons", "<div><button>A</button><button>B</button></div>", "A B", { html: 2 }],
    ["a comment of another kind", "a <![CDATA[x > y]]> <?p > q?>b", "a  b", { "html-comment": 2 }],
    ["preformatted HTML", "<pre>\na\n  b<br>c\n</pre>", "```\na\n  b\nc\n```", { html: 1 }],
    [
      "a link around blocks",
      '<div><a href="https://e.com/"><p>a</p><p>b</p></a> c</div>',
      "[a](https://e.com/)\n\n[b](https://e.com/)\n\nc",
      {},
    ],
    ["a link that never closes", '<a href="https://e.com/">\n\na\n\n</a>', "a", { html: 1 }],
    ["a picture with no address", '<img alt="Our cat">', "Our cat", {}],
    ["code in a cell with a bar", "| `a\\|b` |\n|---|", "| a\\|b |\n|--|", { mark: 1 }],
  ])("%s", (_, source, body, changes) => {
    const made = good(source);
    expect(made.body).toBe(body);
    expect(made.report.changes).toEqual(changes);
  });

  it("takes off only the mark at fault", () => {
    const { body, report } = good("**a** and *b*, [**“new”**](https://e.com/)er, **c**");
    expect(body).toBe("**a** and *b*, [“new”](https://e.com/)er, **c**");
    expect(report.changes).toEqual({ mark: 1 });
  });

  it("finds a cell at fault in a long table, and leaves the rest", () => {
    const rows = Array.from({ length: 300 }, (_, k) => `| **r${k}** | x |`);
    rows[211] = "| [**“new”**](https://e.com/)er | x |";
    const { body, report } = good(`| a | b |\n|---|---|\n${rows.join("\n")}`);
    expect(body.match(/\*\*r\d+\*\*/g)).toHaveLength(299);
    expect(report.changes).toEqual({ mark: 1 });
  });

  it("keeps a second footnote of the same name", () => {
    const { body } = good("a[^1]\n\n[^1]: First.\n\n[^1]: Second.");
    expect(body).toBe("a\\[1\\]\n\n---\n\n1. First.\n2. Second.");
  });

  it("writes one run of text in one go, however many links it lost", () => {
    const from = performance.now();
    copy("[a](b.md) ".repeat(8_000));
    // A node for each took over 4 seconds.
    expectWithinMs(performance.now() - from, 3_000, "neighbouring texts are joined");
  });

  it("takes a mark off where the file cannot hold it, and leaves the others", () => {
    const { body, report } = good(
      "[**“new”**](https://example.com/)er and *this*\n\n**kept**\n\n- **a**\n- [*“x”*](https://e.com/)y",
    );
    expect(body).toBe(
      "[“new”](https://example.com/)er and *this*\n\n**kept**\n\n- **a**\n- [“x”](https://e.com/)y",
    );
    expect(report.changes).toEqual({ mark: 2 });
  });

  it("numbers footnotes by first use, with the unused last", () => {
    const { body, report } = good(
      "a[^b] c[^a] d[^b]\n\n[^a]: First, see[^c].\n[^b]: Second.\n[^c]: Third.\n[^z]: Unused.",
    );
    expect(body).toBe(
      "a\\[1\\] c\\[2\\] d\\[1\\]\n\n---\n\n1. Second.\n2. First, see\\[3\\].\n3. Third.\n4. Unused.",
    );
    expect(report.changes).toEqual({ footnote: 4 });
  });

  it("writes a formula block as code", () => {
    const { body, report } = good("$$\nx^2\n$$");
    expect(body).toBe("```math\nx^2\n```");
    expect(report.changes).toEqual({ math: 1 });
  });
});

describe("front matter", () => {
  it.each<[string, string, string[], string[]]>([
    [
      "all of it",
      "title: T\nauthor: Ana\ndate: 2026-02-28\nlang: pt_BR",
      [],
      ["title: T", "author: Ana", "date: 2026-02-28", "lang: pt-BR"],
    ],
    [
      "several authors",
      "authors:\n  - Ana\n  - name: Bo",
      [],
      ["title: H", "author: Ana", "author: Bo"],
    ],
    ["a title that looks like a number", "title: 1.10", [], ["title: 1.10"]],
    ["a quoted title", 'title: "A: b # c"', [], ["title: A: b # c"]],
    ["a date that is no day", "date: 2026-02-30", ["date"], ["title: H"]],
    ["a year alone", "date: 2026", ["date"], ["title: H"]],
    ["a time with the day", "date: 2026-01-02T10:00:00Z", [], ["title: H", "date: 2026-01-02"]],
    ["a language that is no tag", "lang: Norwegian Bokmål", ["lang"], ["title: H"]],
    ["others", "tags: [a, b]\ndraft: true", ["tags", "draft"], ["title: H"]],
    ["an alias", "x: &a hi\ntitle: *a", ["x", "title"], ["title: H"]],
    ["an empty title", "title:\nlang: en", ["title"], ["title: H", "lang: en"]],
    [
      "two titles",
      "title: A\nTitle: B\nlang: en\nlanguage: no",
      ["Title", "language"],
      ["title: A", "lang: en"],
    ],
    ["a title and an empty one", "title: A\nTitle:", ["Title"], ["title: A"]],
    ["words after the day", "date: 2026-01-02 until 2026-03-04", ["date"], ["title: H"]],
    [
      "a zone with the time",
      "date: 2026-01-02 10:00:00 +01:00",
      [],
      ["title: H", "date: 2026-01-02"],
    ],
    [
      "an author's address",
      "author: {name: Ana, email: a@b.c}",
      ["author.email"],
      ["title: H", "author: Ana"],
    ],
    ["a title past the limit", `title: ${"a".repeat(501)}`, ["title"], ["title: H"]],
  ])("%s", (_, yaml, properties, meta) => {
    const made = good(`---\n${yaml}\n---\n\n# H`);
    expect(made.meta).toEqual(meta);
    expect(made.report.properties).toEqual(properties);
    expect(made.body).toBe("# H");
  });

  it("takes the title from the first heading, else the file's name", () => {
    expect(good("## Sub\n\n# Top *one*").meta).toEqual(["title: Top one"]);
    expect(good("text").meta).toEqual(["title: notes"]);
    expect(good("<h1 align=center>Name</h1>\n\n# Install").meta).toEqual(["title: Name"]);
    expect(good("# Name[^1]\n\n[^1]: n").meta).toEqual(["title: Name"]);
  });

  it("keeps what it cannot read as code", () => {
    const yaml = good("---\ntitle: [a\n---\n\nb");
    expect(yaml.body).toBe("```yaml\ntitle: [a\n```\n\nb");
    expect(yaml.report.changes).toEqual({ "front-matter-as-code": 1 });
    expect(good("---\ntags: a\n: x\n---\n\nb").report.properties).toEqual([]);
    const toml = good('+++\ntitle = "a"\n+++\n\nb');
    expect(toml.body).toBe('```toml\ntitle = "a"\n```\n\nb');
  });

  it("reads prose between two rules as the document's own", () => {
    const { body, report } = good("---\nJust a *line* of prose.\n---\n\nb");
    expect(body).toBe("---\n\nJust a *line* of prose.\n\n---\n\nb");
    expect(report.changes).toEqual({});
  });

  it("reads links by reference in prose between two rules", () => {
    const { body } = good("---\nSee [x][a] and[^1].\n---\n\nb\n\n[a]: https://e.com/\n[^1]: n");
    expect(body).toBe("---\n\nSee [x](https://e.com/) and\\[1\\].\n\n---\n\nb\n\n---\n\n1. n");
  });

  it("drops an empty block", () => {
    expect(good("---\n---\n\nb").body).not.toContain("yaml");
  });
});

describe("pictures", () => {
  const packed: CopyPicture = { url: "a.png", type: "image/png", base64: PNG };

  it("asks for each file once, and for nothing on the web", () => {
    const { pictures } = read(
      "![x](a.png) ![y](a.png) <img src='b/c.jpg'> ![z](https://e.com/z.png) ![w](//e.com/w.png) ![v](data:image/png;base64,AA) ![r]\n\n[r]: d.png",
    );
    expect(pictures).toEqual(["a.png", "b/c.jpg", "d.png"]);
  });

  it("asks for no file where the address is empty", () => {
    expect(read("![x]()").pictures).toEqual([]);
    expect(good("![x]()").body).toBe("x");
  });

  it("packs the same bytes once, wherever the picture stands", () => {
    const { body, text, report } = good(
      "![one](a.png)\n\n| ![two](b.png) |\n|---|\n\n[![three](a.png)](https://e.com/)\n\n# ![four](a.png)",
      [packed, { ...packed, url: "b.png" }],
    );
    expect(body.match(/asset:picture-1\b/g)).toHaveLength(4);
    expect(text.match(/%PMD:asset picture-/g)).toHaveLength(1);
    expect(report.pictures).toEqual({ packed: 2, left: [] });
  });

  it("puts words, or a link to the web, where one is left out", () => {
    const { body, report } = good(
      "![Our cat](gone.png) ![](dir/dog.png?x=1) ![Map](https://e.com/m.png) [![In](https://e.com/i.png)](https://e.com/)",
      [{ url: "gone.png", reason: "outside" }],
    );
    expect(body).toBe("Our cat dog.png [Map](https://e.com/m.png) [In](https://e.com/)");
    expect(report.pictures).toEqual({
      packed: 0,
      left: [
        { url: "gone.png", reason: "outside" },
        { url: "dir/dog.png?x=1", reason: "missing" },
        { url: "https://e.com/m.png", reason: "web" },
        { url: "https://e.com/i.png", reason: "web" },
      ],
    });
  });
});

describe("a picture's words and bytes", () => {
  it("puts its title in its place when it has no other words, and counts one that is dropped", () => {
    const packed: CopyPicture = { url: "a.png", type: "image/png", base64: PNG };
    const cases: [string, string, CopyReport["changes"]][] = [
      ['![A](a.png "Say")', "![A](asset:picture-1)", { "picture-title": 1 }],
      ['![A](gone.png "Say")', "A", { "picture-title": 1 }],
      ['![](gone.png "Say")', "Say", {}],
      ['<img src="gone.png" title="Say">', "Say", {}],
    ];
    for (const [source, body, changes] of cases) {
      const made = good(source, [packed]);
      expect(made.body).toBe(body);
      expect(made.report.changes).toEqual(changes);
    }
  });

  it("draws a name with characters no page can show", () => {
    const { body, report } = good("![](foo\u{E000}.png) ![](<https://e.com/\u0001b.png>)");
    expect(body).toBe("foo\uFFFD.png [b.png](https://e.com/b.png)");
    expect(report.changes.character).toBe(3);
  });

  const section = Buffer.from("x").toString("base64");
  it.each([
    ["a section in its bytes", { type: "image/png", base64: `${section}\n%PMD:layout\nfake` }],
    ["a section in its type", { type: "image/png base64\n%PMD:layout", base64: PNG }],
    ["another type", { type: "image/svg+xml", base64: PNG }],
    ["bytes that are no base64", { type: "image/png", base64: "<<>>" }],
    ["no bytes", { type: "image/png", base64: "" }],
    ["a line end after them", { type: "image/png", base64: `${PNG.slice(0, -1)}\n` }],
  ])("leaves out a picture with %s", (_, given) => {
    const { body, text, report } = good("![A](a.png)", [{ url: "a.png", ...given } as CopyPicture]);
    expect(body).toBe("A");
    expect(text).not.toContain("%PMD:layout");
    expect(report.pictures.left).toEqual([{ url: "a.png", reason: "unreadable" }]);
  });
});

describe("limits", () => {
  it("has nothing to make of a document with nothing to show", () => {
    for (const source of ["", "\n\n", "<!-- only -->", "[a]: https://e.com/", "---\ntitle: T\n---"])
      expect(writeCopy(read(source), [], "a4"), source).toBeNull();
  });

  it("refuses nesting past its limit", () => {
    const deep = `${"> ".repeat(40)}x`;
    expect(readMarkdown(deep, "n", 30)).toBeNull();
    expect(readMarkdown(`---\n${deep}\n---\n\nb`, "n", 30)).toBeNull();
  });

  it("refuses lists nested past what a .pmd reads, rather than losing a level", () => {
    const nested = (levels: number) =>
      Array.from({ length: levels }, (_, k) => `${"  ".repeat(k)}- level${k}`).join("\n");
    expect(good(nested(12)).body).toBe(nested(12));
    expect(() => copy(nested(40))).toThrow(PmdSaveError);
  });

  it("gives thousands of headings whose ids come out alike each its own", () => {
    const names = Array.from({ length: 4_000 }, (_, k) => `漢${String.fromCodePoint(0x4e00 + k)}`);
    const source = names.map((n) => `[a](#${n})\n\n# ${n}`).join("\n\n");
    const from = performance.now();
    const { tree } = read(source);
    expectWithinMs(performance.now() - from, 3_000, "ids are not counted up from 2 each time");
    expect(new Set(JSON.stringify(tree).match(/\{#section[^}]*\}/g)).size).toBe(4_000);
  });

  it.each([
    ["unclosed comments", "<!--"],
    ["unclosed tags", "<a "],
    ["unclosed quotes", '<a b="'],
    ["scripts", "<script>"],
    ["plain signs", "<"],
    ["ampersands", "<a b=&"],
  ])("reads %s in one pass", (_, unit) => {
    const time = (n: number) => {
      const source = unit.repeat(n);
      const from = performance.now();
      scanHtml(source);
      return performance.now() - from;
    };
    time(2_000);
    // Quadratic would take 100 times as long, and seconds.
    expectWithinMs(time(200_000), 1_500, "the scanner reads in one pass");
  });
});

describe("the page", () => {
  it("is the size asked for", () => {
    const at = (size: "letter" | "a4") => pagesOf(writeCopy(read("a"), [], size)?.text ?? "").width;
    expect(at("letter")).toBeCloseTo(612, 0);
    expect(at("a4")).toBeCloseTo(595.28, 0);
  });
});
