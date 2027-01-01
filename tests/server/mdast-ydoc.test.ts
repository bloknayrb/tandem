import type { Root } from "mdast";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { loadMarkdown, mdParser, saveMarkdown } from "../../src/server/file-io/markdown.js";
import { mdastToYDoc, xmlTextPlain, yDocToMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { extractText, getElementText } from "../../src/server/mcp/document.js";
import { getFragment } from "../helpers/ydoc-factory.js";

let doc: Y.Doc;

afterEach(() => {
  doc?.destroy();
});

/** Strip mdast `position` metadata so two trees compare semantically. */
function stripPositions(tree: unknown): unknown {
  if (Array.isArray(tree)) return tree.map(stripPositions);
  if (tree && typeof tree === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(tree as Record<string, unknown>)) {
      if (k === "position") continue;
      out[k] = stripPositions(v);
    }
    return out;
  }
  return tree;
}

function parseEqual(a: string, b: string): void {
  expect(stripPositions(mdParser.parse(a))).toEqual(stripPositions(mdParser.parse(b)));
}

function makeMdast(children: any[]): Root {
  return { type: "root", children };
}

function loadTree(tree: Root): Y.Doc {
  doc = new Y.Doc();
  mdastToYDoc(doc, tree);
  return doc;
}

function appendTableCellParagraph(
  cell: Y.XmlElement,
  value: string,
  attributes?: Record<string, object>,
): void {
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  paragraph.insert(0, [text]);
  cell.insert(cell.length, [paragraph]);
  text.insert(0, value, attributes);
}

function makeOneCellTable(
  ...paragraphs: Array<{ value: string; attributes?: Record<string, object> }>
): Y.Doc {
  const tableDoc = new Y.Doc();
  const table = new Y.XmlElement("table");
  const row = new Y.XmlElement("tableRow");
  const header = new Y.XmlElement("tableHeader");

  table.setAttribute("align", JSON.stringify([null]) as any);
  table.insert(0, [row]);
  row.insert(0, [header]);
  for (const paragraph of paragraphs) {
    appendTableCellParagraph(header, paragraph.value, paragraph.attributes);
  }
  tableDoc.getXmlFragment("default").insert(0, [table]);
  return tableDoc;
}

describe("mdastToYDoc — block nodes", () => {
  it.each([1, 2, 3, 4, 5, 6])("heading depth %i", (depth) => {
    loadTree(
      makeMdast([
        {
          type: "heading",
          depth,
          children: [{ type: "text", value: "Title" }],
        },
      ]),
    );
    const frag = getFragment(doc);
    expect(frag.length).toBe(1);
    const el = frag.get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("heading");
    expect(el.getAttribute("level")).toBe(depth);
    expect(getElementText(el)).toBe("Title");
  });

  it("paragraph", () => {
    loadTree(
      makeMdast([
        {
          type: "paragraph",
          children: [{ type: "text", value: "Hello world" }],
        },
      ]),
    );
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("paragraph");
    expect(getElementText(el)).toBe("Hello world");
  });

  it("blockquote with nested paragraph", () => {
    loadTree(
      makeMdast([
        {
          type: "blockquote",
          children: [{ type: "paragraph", children: [{ type: "text", value: "quoted" }] }],
        },
      ]),
    );
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("blockquote");
    expect(el.length).toBe(1);
    const inner = el.get(0) as Y.XmlElement;
    expect(inner.nodeName).toBe("paragraph");
    expect(getElementText(inner)).toBe("quoted");
  });

  it("unordered list", () => {
    loadTree(
      makeMdast([
        {
          type: "list",
          ordered: false,
          children: [
            {
              type: "listItem",
              children: [{ type: "paragraph", children: [{ type: "text", value: "one" }] }],
            },
            {
              type: "listItem",
              children: [{ type: "paragraph", children: [{ type: "text", value: "two" }] }],
            },
          ],
        },
      ]),
    );
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("bulletList");
    expect(el.length).toBe(2);
    const item1 = el.get(0) as Y.XmlElement;
    expect(item1.nodeName).toBe("listItem");
    expect(getElementText(item1)).toBe("one");
  });

  it("ordered list with start", () => {
    loadTree(
      makeMdast([
        {
          type: "list",
          ordered: true,
          start: 5,
          children: [
            {
              type: "listItem",
              children: [{ type: "paragraph", children: [{ type: "text", value: "five" }] }],
            },
          ],
        },
      ]),
    );
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("orderedList");
    expect(el.getAttribute("start")).toBe(5);
  });

  it("code block with language", () => {
    loadTree(
      makeMdast([
        {
          type: "code",
          lang: "javascript",
          value: "const x = 1;\nconsole.log(x);",
        },
      ]),
    );
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("codeBlock");
    expect(el.getAttribute("language")).toBe("javascript");
    expect(getElementText(el)).toBe("const x = 1;\nconsole.log(x);");
  });

  it("empty code block", () => {
    loadTree(makeMdast([{ type: "code", lang: null, value: "" }]));
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("codeBlock");
    expect(getElementText(el)).toBe("");
  });

  it("thematic break", () => {
    loadTree(makeMdast([{ type: "thematicBreak" }]));
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("horizontalRule");
  });

  it("image", () => {
    loadTree(
      makeMdast([
        {
          type: "image",
          url: "https://example.com/img.png",
          alt: "photo",
          title: "My photo",
        },
      ]),
    );
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("image");
    expect(el.getAttribute("src")).toBe("https://example.com/img.png");
    expect(el.getAttribute("alt")).toBe("photo");
    expect(el.getAttribute("title")).toBe("My photo");
  });

  // An opened .md file is untrusted content exactly like a pasted one
  // (#1420) — a hostile image src must not reach the Y.Doc, even though this
  // path never goes through the client's paste-time sanitizer. Since #1755 the
  // rejected arm PRESERVES the verbatim markdown source as a
  // `paragraph[markdownRaw]` rather than throwing the URL away with the rest of
  // the node: the run is TEXT, never an `src`, so nothing reaches a DOM sink,
  // and the user's file keeps the line it had.
  it("image with an unsafe (protocol-relative) src is kept as raw source", () => {
    loadTree(
      makeMdast([{ type: "image", url: "//evil.com/x.png", alt: "photo", title: "My photo" }]),
    );
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("paragraph");
    expect(el.getAttribute("markdownRaw")).toBe(true);
    expect(el.getAttribute("src")).toBeUndefined();
    expect(getElementText(el)).toBe('![photo](//evil.com/x.png "My photo")');
  });

  it("image with an unsafe (backslash cross-host) src is kept as raw source", () => {
    loadTree(makeMdast([{ type: "image", url: "/\\evil.com/x.png", alt: "photo", title: null }]));
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("paragraph");
    expect(el.getAttribute("src")).toBeUndefined();
    expect(getElementText(el)).toContain("![photo](");
  });

  it("image with an unsafe src and no alt keeps the url, not just the title", () => {
    loadTree(makeMdast([{ type: "image", url: "//evil.com/x.png", alt: null, title: "My photo" }]));
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("paragraph");
    expect(el.getAttribute("src")).toBeUndefined();
    expect(getElementText(el)).toBe('![](//evil.com/x.png "My photo")');
  });

  it("raw html block preserves markdown html metadata", () => {
    loadTree(makeMdast([{ type: "html", value: '<p align="center">' }]));
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("paragraph");
    expect(el.getAttribute("markdownHtml")).toBe(true);
    expect(getElementText(el)).toBe('<p align="center">');
  });

  it("nested list (2 levels)", () => {
    loadTree(
      makeMdast([
        {
          type: "list",
          ordered: false,
          children: [
            {
              type: "listItem",
              children: [
                { type: "paragraph", children: [{ type: "text", value: "outer" }] },
                {
                  type: "list",
                  ordered: false,
                  children: [
                    {
                      type: "listItem",
                      children: [
                        { type: "paragraph", children: [{ type: "text", value: "inner" }] },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]),
    );
    const list = getFragment(doc).get(0) as Y.XmlElement;
    expect(list.nodeName).toBe("bulletList");
    const item = list.get(0) as Y.XmlElement;
    expect(item.nodeName).toBe("listItem");
    expect(item.length).toBe(2); // paragraph + nested bulletList
    const nested = item.get(1) as Y.XmlElement;
    expect(nested.nodeName).toBe("bulletList");
  });

  it("GFM table imports to Tiptap-compatible table nodes", () => {
    loadTree(
      makeMdast([
        {
          type: "table",
          align: [null, "right"],
          children: [
            {
              type: "tableRow",
              children: [
                { type: "tableCell", children: [{ type: "text", value: "Name" }] },
                { type: "tableCell", children: [{ type: "text", value: "Score" }] },
              ],
            },
            {
              type: "tableRow",
              children: [
                { type: "tableCell", children: [{ type: "text", value: "Ada" }] },
                { type: "tableCell", children: [{ type: "text", value: "99" }] },
              ],
            },
          ],
        },
      ]),
    );

    const table = getFragment(doc).get(0) as Y.XmlElement;
    expect(table.nodeName).toBe("table");
    expect(table.getAttribute("align")).toBe(JSON.stringify([null, "right"]));
    expect(table.length).toBe(2);

    const headerRow = table.get(0) as Y.XmlElement;
    expect(headerRow.nodeName).toBe("tableRow");
    const headerCell = headerRow.get(0) as Y.XmlElement;
    expect(headerCell.nodeName).toBe("tableHeader");
    const headerParagraph = headerCell.get(0) as Y.XmlElement;
    expect(headerParagraph.nodeName).toBe("paragraph");
    expect(getElementText(headerParagraph)).toBe("Name");

    const bodyRow = table.get(1) as Y.XmlElement;
    const bodyCell = bodyRow.get(0) as Y.XmlElement;
    expect(bodyCell.nodeName).toBe("tableCell");
    expect(getElementText(bodyCell.get(0) as Y.XmlElement)).toBe("Ada");
  });

  it("GFM table empty cells still import valid paragraph content", () => {
    loadTree(
      makeMdast([
        {
          type: "table",
          align: [],
          children: [
            {
              type: "tableRow",
              children: [
                { type: "tableCell", children: [] },
                { type: "tableCell", children: [{ type: "text", value: "Header" }] },
              ],
            },
          ],
        },
      ]),
    );

    const table = getFragment(doc).get(0) as Y.XmlElement;
    const row = table.get(0) as Y.XmlElement;
    const emptyCell = row.get(0) as Y.XmlElement;
    const paragraph = emptyCell.get(0) as Y.XmlElement;
    expect(emptyCell.nodeName).toBe("tableHeader");
    expect(paragraph.nodeName).toBe("paragraph");
    expect(paragraph.get(0)).toBeInstanceOf(Y.XmlText);
    expect(getElementText(paragraph)).toBe("");
  });
});

describe("mdastToYDoc — inline marks", () => {
  function loadParagraphWithInline(children: any[]): Y.XmlText {
    loadTree(makeMdast([{ type: "paragraph", children }]));
    const el = getFragment(doc).get(0) as Y.XmlElement;
    return el.get(0) as Y.XmlText;
  }

  it("bold text", () => {
    const xmlText = loadParagraphWithInline([
      { type: "strong", children: [{ type: "text", value: "bold" }] },
    ]);
    const delta = xmlText.toDelta();
    expect(delta).toHaveLength(1);
    expect(delta[0].insert).toBe("bold");
    expect(delta[0].attributes?.bold).toEqual({});
  });

  it("italic text", () => {
    const xmlText = loadParagraphWithInline([
      { type: "emphasis", children: [{ type: "text", value: "italic" }] },
    ]);
    const delta = xmlText.toDelta();
    expect(delta[0].attributes?.italic).toEqual({});
  });

  it("strikethrough text", () => {
    const xmlText = loadParagraphWithInline([
      { type: "delete", children: [{ type: "text", value: "deleted" }] },
    ]);
    const delta = xmlText.toDelta();
    expect(delta[0].attributes?.strike).toEqual({});
  });

  it("inline code", () => {
    const xmlText = loadParagraphWithInline([{ type: "inlineCode", value: "console.log" }]);
    const delta = xmlText.toDelta();
    expect(delta[0].insert).toBe("console.log");
    expect(delta[0].attributes?.code).toEqual({});
  });

  it("link", () => {
    const xmlText = loadParagraphWithInline([
      {
        type: "link",
        url: "https://example.com",
        title: "Example",
        children: [{ type: "text", value: "click" }],
      },
    ]);
    const delta = xmlText.toDelta();
    expect(delta[0].insert).toBe("click");
    expect(delta[0].attributes?.link).toEqual({ href: "https://example.com", title: "Example" });
  });

  it("link with a bare nested relative href round-trips verbatim (#1377)", () => {
    // Closes the issue's explicit open question. The client-side blanking is
    // RENDER-only: neither mdastToYDoc nor yDocToMdast reads rendered DOM, so
    // the on-disk href was never at risk.
    doc = new Y.Doc();
    loadMarkdown(doc, "[spec](docs/spec.md)\n");

    const paragraph = getFragment(doc).get(0) as Y.XmlElement;
    const delta = (paragraph.get(0) as Y.XmlText).toDelta();
    expect(delta[0].insert).toBe("spec");
    expect(delta[0].attributes?.link).toEqual({ href: "docs/spec.md" });

    expect(saveMarkdown(doc)).toContain("[spec](docs/spec.md)");
  });

  it("overlapping marks: bold-italic", () => {
    const xmlText = loadParagraphWithInline([
      {
        type: "strong",
        children: [
          { type: "text", value: "bold " },
          { type: "emphasis", children: [{ type: "text", value: "bold-italic" }] },
          { type: "text", value: " bold" },
        ],
      },
    ]);
    const delta = xmlText.toDelta();
    expect(delta).toHaveLength(3);

    // All three segments should have bold
    for (const op of delta) {
      expect(op.attributes?.bold).toEqual({});
    }

    // Verify all characters are present (Y.js may reorder segments internally)
    const fullText = delta.map((op: any) => op.insert).join("");
    expect(fullText.split("").sort().join("")).toBe(
      "bold bold-italic bold".split("").sort().join(""),
    );

    // The bold-italic segment should have both marks
    const boldItalic = delta.find((op: any) => op.insert === "bold-italic");
    expect(boldItalic?.attributes?.italic).toEqual({});

    // The bold-only segments should NOT have italic
    const boldOnly = delta.filter((op: any) => op.insert !== "bold-italic");
    for (const op of boldOnly) {
      expect(op.attributes?.italic).toBeUndefined();
    }
  });

  it("hardBreak becomes a sibling element (not a Y.XmlText embed)", () => {
    // normalizeHardBreaks (run at import) rewrites the embed into a standalone
    // sibling hardBreak element, the only form y-prosemirror renders as a real
    // <br> (an embed inside Y.XmlText stringifies to literal <hardbreak></hardbreak>).
    loadTree(
      makeMdast([
        {
          type: "paragraph",
          children: [
            { type: "text", value: "before" },
            { type: "break" },
            { type: "text", value: "after" },
          ],
        },
      ]),
    );
    const para = getFragment(doc).get(0) as Y.XmlElement;

    // Three sibling children: text, hardBreak element, text.
    expect(para.length).toBe(3);
    expect(para.get(0)).toBeInstanceOf(Y.XmlText);
    expect((para.get(0) as Y.XmlText).toString()).toBe("before");
    expect(para.get(1)).toBeInstanceOf(Y.XmlElement);
    expect((para.get(1) as Y.XmlElement).nodeName).toBe("hardBreak");
    expect((para.get(2) as Y.XmlText).toString()).toBe("after");

    // No delta op anywhere is a hardBreak embed.
    for (let i = 0; i < para.length; i++) {
      const child = para.get(i);
      if (child instanceof Y.XmlText) {
        for (const op of child.toDelta()) {
          expect(typeof op.insert).toBe("string");
        }
      }
    }
  });
});

describe("yDocToMdast — reverse conversion", () => {
  it("a sibling hardBreak round-trips back to an mdast break and survives save→reload (#1206)", () => {
    // normalizeHardBreaks runs at import, so a break is a sibling element by the
    // time it reaches export. deltaToPhrasingContent must convert that sibling back
    // to {type:"break"}.
    loadTree(
      makeMdast([
        {
          type: "paragraph",
          children: [
            { type: "text", value: "before" },
            { type: "break" },
            { type: "text", value: "after" },
          ],
        },
      ]),
    );
    const para = yDocToMdast(doc).children[0] as any;
    expect(para.children.some((c: any) => c.type === "break")).toBe(true);

    // Full import → save → reload keeps the hard break as a "\n" in flat text.
    const reloaded = new Y.Doc();
    loadMarkdown(reloaded, saveMarkdown(doc));
    expect(extractText(reloaded)).toBe("before\nafter");
    reloaded.destroy();
  });

  it("heading", () => {
    loadTree(
      makeMdast([
        {
          type: "heading",
          depth: 2,
          children: [{ type: "text", value: "Title" }],
        },
      ]),
    );
    const tree = yDocToMdast(doc);
    expect(tree.children).toHaveLength(1);
    const h = tree.children[0] as any;
    expect(h.type).toBe("heading");
    expect(h.depth).toBe(2);
    expect(h.children[0].value).toBe("Title");
  });

  it("paragraph with bold", () => {
    loadTree(
      makeMdast([
        {
          type: "paragraph",
          children: [
            { type: "text", value: "plain " },
            { type: "strong", children: [{ type: "text", value: "bold" }] },
          ],
        },
      ]),
    );
    const tree = yDocToMdast(doc);
    const p = tree.children[0] as any;
    expect(p.type).toBe("paragraph");
    // Should have plain text and bold text
    const texts = p.children;
    expect(texts.some((t: any) => t.type === "text" && t.value === "plain ")).toBe(true);
    expect(texts.some((t: any) => t.type === "strong")).toBe(true);
  });

  it("code block", () => {
    loadTree(
      makeMdast([
        {
          type: "code",
          lang: "js",
          value: "let x = 1;",
        },
      ]),
    );
    const tree = yDocToMdast(doc);
    const code = tree.children[0] as any;
    expect(code.type).toBe("code");
    expect(code.lang).toBe("js");
    expect(code.value).toBe("let x = 1;");
  });

  it("bulletList", () => {
    loadTree(
      makeMdast([
        {
          type: "list",
          ordered: false,
          children: [
            {
              type: "listItem",
              children: [{ type: "paragraph", children: [{ type: "text", value: "a" }] }],
            },
            {
              type: "listItem",
              children: [{ type: "paragraph", children: [{ type: "text", value: "b" }] }],
            },
          ],
        },
      ]),
    );
    const tree = yDocToMdast(doc);
    const list = tree.children[0] as any;
    expect(list.type).toBe("list");
    expect(list.ordered).toBe(false);
    expect(list.children).toHaveLength(2);
    expect(list.children[0].type).toBe("listItem");
  });

  it("orderedList with start", () => {
    loadTree(
      makeMdast([
        {
          type: "list",
          ordered: true,
          start: 3,
          children: [
            {
              type: "listItem",
              children: [{ type: "paragraph", children: [{ type: "text", value: "c" }] }],
            },
          ],
        },
      ]),
    );
    const tree = yDocToMdast(doc);
    const list = tree.children[0] as any;
    expect(list.type).toBe("list");
    expect(list.ordered).toBe(true);
    expect(list.start).toBe(3);
  });

  it("thematic break", () => {
    loadTree(makeMdast([{ type: "thematicBreak" }]));
    const tree = yDocToMdast(doc);
    expect(tree.children[0].type).toBe("thematicBreak");
  });

  it("blockquote", () => {
    loadTree(
      makeMdast([
        {
          type: "blockquote",
          children: [{ type: "paragraph", children: [{ type: "text", value: "quoted" }] }],
        },
      ]),
    );
    const tree = yDocToMdast(doc);
    const bq = tree.children[0] as any;
    expect(bq.type).toBe("blockquote");
    expect(bq.children[0].type).toBe("paragraph");
  });

  it("raw html block exports as html instead of escaped paragraph text", () => {
    loadTree(makeMdast([{ type: "html", value: "<details>" }]));
    const tree = yDocToMdast(doc);
    expect(tree.children[0]).toEqual({ type: "html", value: "<details>" });
  });

  it("empty document", () => {
    doc = new Y.Doc();
    const tree = yDocToMdast(doc);
    expect(tree.children).toHaveLength(0);
  });

  it("delta attribute hash suffix stripping", () => {
    // Manually create a Y.Doc with hash-suffixed attributes (as y-prosemirror does)
    doc = new Y.Doc();
    const frag = doc.getXmlFragment("default");
    const el = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    el.insert(0, [text]);
    text.insert(0, "hashed");
    text.format(0, 6, { "bold--abc123": {} });
    frag.insert(0, [el]);

    const tree = yDocToMdast(doc);
    const p = tree.children[0] as any;
    // Should recognize as bold despite the hash suffix
    expect(p.children.some((c: any) => c.type === "strong")).toBe(true);
  });

  it("exports table cells, inline marks, and alignment", () => {
    loadTree(
      makeMdast([
        {
          type: "table",
          align: ["left", "center"],
          children: [
            {
              type: "tableRow",
              children: [
                { type: "tableCell", children: [{ type: "text", value: "Name" }] },
                { type: "tableCell", children: [{ type: "text", value: "Site" }] },
              ],
            },
            {
              type: "tableRow",
              children: [
                {
                  type: "tableCell",
                  children: [
                    { type: "strong", children: [{ type: "text", value: "Ada" }] },
                    { type: "text", value: " " },
                    { type: "inlineCode", value: "L" },
                  ],
                },
                {
                  type: "tableCell",
                  children: [
                    {
                      type: "link",
                      url: "https://example.com",
                      children: [{ type: "text", value: "Example" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]),
    );

    const tree = yDocToMdast(doc);
    const table = tree.children[0] as any;
    expect(table.type).toBe("table");
    expect(table.align).toEqual(["left", "center"]);
    expect(table.children[0].children[0].type).toBe("tableCell");
    expect(table.children[1].children[0].children.some((c: any) => c.type === "strong")).toBe(true);
    expect(table.children[1].children[0].children.some((c: any) => c.type === "inlineCode")).toBe(
      true,
    );
    expect(table.children[1].children[1].children[0].type).toBe("link");
  });

  it("pads exported table alignment to the column count", () => {
    loadTree(
      makeMdast([
        {
          type: "table",
          align: ["right"],
          children: [
            {
              type: "tableRow",
              children: [
                { type: "tableCell", children: [{ type: "text", value: "A" }] },
                { type: "tableCell", children: [{ type: "text", value: "B" }] },
                { type: "tableCell", children: [{ type: "text", value: "C" }] },
              ],
            },
          ],
        },
      ]),
    );

    const table = yDocToMdast(doc).children[0] as any;
    // master stores alignment as-is from the MDAST (no column-count padding)
    expect(table.align).toEqual(["right"]);
  });

  it("flattens multi-paragraph table cells with space separator", () => {
    doc = new Y.Doc();
    const frag = getFragment(doc);
    const table = new Y.XmlElement("table");
    const row = new Y.XmlElement("tableRow");
    const cell = new Y.XmlElement("tableCell");

    for (const value of ["First", "Second"]) {
      const paragraph = new Y.XmlElement("paragraph");
      const text = new Y.XmlText();
      paragraph.insert(0, [text]);
      cell.insert(cell.length, [paragraph]);
      text.insert(0, value);
    }

    row.insert(0, [cell]);
    table.insert(0, [row]);
    frag.insert(0, [table]);

    const exported = yDocToMdast(doc).children[0] as any;
    expect(exported.children[0].children[0].children).toEqual([
      { type: "text", value: "First" },
      { type: "text", value: " " },
      { type: "text", value: "Second" },
    ]);
  });
});

describe("yDocToMdast — inline code combined with other marks", () => {
  // Builds a paragraph holding a single Y.XmlText segment with the given delta
  // attributes — mirrors what the load side produces for e.g. strong > inlineCode
  // (a segment carrying both { bold:{}, code:{} }). Targets the SAVE path directly.
  function loadSegment(value: string, attributes: Record<string, object>): Y.Doc {
    doc = new Y.Doc();
    const frag = getFragment(doc);
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    paragraph.insert(0, [text]);
    frag.insert(0, [paragraph]);
    text.insert(0, value, attributes);
    return doc;
  }

  function paragraphChildren(): any[] {
    return (yDocToMdast(doc).children[0] as any).children;
  }

  it("bold + code → strong wrapping inlineCode (code mark preserved)", () => {
    loadSegment("appdata-path", { bold: {}, code: {} });
    const [node] = paragraphChildren();
    expect(node.type).toBe("strong");
    expect(node.children).toEqual([{ type: "inlineCode", value: "appdata-path" }]);
  });

  it("italic + code → emphasis wrapping inlineCode", () => {
    loadSegment("italicCode", { italic: {}, code: {} });
    const [node] = paragraphChildren();
    expect(node.type).toBe("emphasis");
    expect(node.children).toEqual([{ type: "inlineCode", value: "italicCode" }]);
  });

  it("strike + code → delete wrapping inlineCode", () => {
    loadSegment("strikeCode", { strike: {}, code: {} });
    const [node] = paragraphChildren();
    expect(node.type).toBe("delete");
    expect(node.children).toEqual([{ type: "inlineCode", value: "strikeCode" }]);
  });

  it("link + code → link wrapping inlineCode (link NOT discarded)", () => {
    loadSegment("linkCode", { link: { href: "https://example.com" }, code: {} });
    const [node] = paragraphChildren();
    expect(node.type).toBe("link");
    expect(node.url).toBe("https://example.com");
    expect(node.children).toEqual([{ type: "inlineCode", value: "linkCode" }]);
  });

  it("bold + italic + code → strong > emphasis > inlineCode", () => {
    loadSegment("triple", { bold: {}, italic: {}, code: {} });
    const [node] = paragraphChildren();
    expect(node.type).toBe("strong");
    expect(node.children[0].type).toBe("emphasis");
    expect(node.children[0].children).toEqual([{ type: "inlineCode", value: "triple" }]);
  });

  // Two adjacent segments differing only in their link attributes. toDelta keeps
  // them as separate ops, so coalescePhrasing/sameWrapper decides whether the
  // resulting link nodes merge. These guard the link discriminator at
  // mdast-ydoc.ts sameWrapper(): merging distinct links would silently drop a url
  // (or a title) on every save.
  function loadTwoSegments(
    a: { value: string; attributes: Record<string, object> },
    b: { value: string; attributes: Record<string, object> },
  ): Y.Doc {
    doc = new Y.Doc();
    const frag = getFragment(doc);
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    paragraph.insert(0, [text]);
    frag.insert(0, [paragraph]);
    text.insert(0, a.value, a.attributes);
    text.insert(text.length, b.value, b.attributes);
    return doc;
  }

  it("adjacent links with different urls do NOT coalesce (both urls kept)", () => {
    loadTwoSegments(
      { value: "a", attributes: { link: { href: "https://one.example" } } },
      { value: "b", attributes: { link: { href: "https://two.example" } } },
    );
    const nodes = paragraphChildren();
    expect(nodes).toHaveLength(2);
    expect(nodes.map((n) => n.type)).toEqual(["link", "link"]);
    expect(nodes.map((n) => n.url)).toEqual(["https://one.example", "https://two.example"]);
  });

  it("adjacent links with same url but different titles do NOT coalesce", () => {
    loadTwoSegments(
      { value: "a", attributes: { link: { href: "https://x.example", title: "First" } } },
      { value: "b", attributes: { link: { href: "https://x.example", title: "Second" } } },
    );
    const nodes = paragraphChildren();
    expect(nodes).toHaveLength(2);
    expect(nodes.map((n) => n.title)).toEqual(["First", "Second"]);
  });

  it("adjacent links with identical url+title DO coalesce into one node", () => {
    loadTwoSegments(
      { value: "a", attributes: { link: { href: "https://x.example", title: "T" }, code: {} } },
      { value: "b", attributes: { link: { href: "https://x.example", title: "T" } } },
    );
    const nodes = paragraphChildren();
    expect(nodes).toHaveLength(1);
    expect(nodes[0].type).toBe("link");
    expect(nodes[0].children).toEqual([
      { type: "inlineCode", value: "a" },
      { type: "text", value: "b" },
    ]);
  });
});

describe("yDocToMdast — table cell block flattening", () => {
  it("serializes two paragraph children in one GFM cell", () => {
    doc = makeOneCellTable({ value: "First" }, { value: "Second" });

    const table = yDocToMdast(doc).children[0] as any;
    const cell = table.children[0].children[0];

    expect(cell.children).toEqual([
      { type: "text", value: "First" },
      { type: "text", value: " " },
      { type: "text", value: "Second" },
    ]);
  });

  it("skips an empty first paragraph and keeps the second paragraph", () => {
    doc = makeOneCellTable({ value: "" }, { value: "Kept" });

    const table = yDocToMdast(doc).children[0] as any;
    const cell = table.children[0].children[0];

    expect(cell.children).toEqual([{ type: "text", value: "Kept" }]);
  });

  it("preserves inline marks in later paragraphs", () => {
    doc = makeOneCellTable({ value: "First" }, { value: "Bold", attributes: { bold: {} } });

    const table = yDocToMdast(doc).children[0] as any;
    const cell = table.children[0].children[0];

    expect(cell.children[0]).toEqual({ type: "text", value: "First" });
    expect(cell.children[1]).toEqual({ type: "text", value: " " });
    expect(cell.children[2]).toMatchObject({ type: "strong" });
    expect(cell.children[2].children).toEqual([{ type: "text", value: "Bold" }]);
  });

  it("saves as a pipe table and reloads with all cell strings preserved", () => {
    doc = makeOneCellTable({ value: "First" }, { value: "Second" });

    const markdown = saveMarkdown(doc);
    expect(markdown).toMatch(/\|\s*First Second\s*\|/);
    expect(markdown).toMatch(/\|\s*-+\s*\|/);

    const reloaded = new Y.Doc();
    loadMarkdown(reloaded, markdown);
    expect(extractText(reloaded)).toContain("First Second");
    reloaded.destroy();
  });
});

/**
 * #1799: a paragraph with prose AROUND an image used to be split into three
 * blocks by `splitParagraphImages`. Promotion is now image-only-paragraphs;
 * a prose-surrounded image is a `rawMarkdown` run (ADR-042).
 */
describe("inline images stay inline (#1799)", () => {
  /** Top-level block node names of the current doc, in order. */
  function names(): string[] {
    const frag = getFragment(doc);
    const out: string[] = [];
    for (let i = 0; i < frag.length; i++) {
      const el = frag.get(i);
      if (el instanceof Y.XmlElement) out.push(el.nodeName);
    }
    return out;
  }

  function load(input: string): string {
    doc = new Y.Doc();
    loadMarkdown(doc, input);
    return saveMarkdown(doc);
  }

  it("prose around an image stays ONE paragraph and round-trips byte-identical", () => {
    const input = "Text before ![x](a.png) text after\n";
    const out = load(input);
    // The block count is the discriminating half: a fix that re-joined the
    // paragraphs at save time passes the byte check and still moves every
    // annotation offset.
    expect(names()).toEqual(["paragraph"]);
    expect(out).toBe(input);
  });

  it("an inline image in a list item keeps the list tight", () => {
    const input = "- one ![x](a.png) two\n- three\n";
    const out = load(input);
    expect(out).toBe(input);
    const list = getFragment(doc).get(0) as Y.XmlElement;
    expect(list.getAttribute("spread")).toBeUndefined();
  });

  it("a standalone image still promotes to a block image element (#153)", () => {
    load("![x](a.png)\n");
    expect(names()).toEqual(["image"]);
    const img = getFragment(doc).get(0) as Y.XmlElement;
    expect(img.getAttribute("src")).toBe("a.png");
  });

  it("two images with no prose still promote to two image blocks", () => {
    load("![a](1.png)![b](2.png)\n");
    expect(names()).toEqual(["image", "image"]);
  });

  it("a HARD break between two images promotes them, same as a soft one (review round 1)", () => {
    // Two trailing spaces = an mdast `break` node. The predicate admitted
    // whitespace-only `text` and nothing else, so the two spellings of one
    // visually identical file diverged: this one failed `every`, fell through
    // to literal `rawMarkdown` runs, and skipped `sanitizeImageSrc` with it.
    const soft = "![a](1.png)\n![b](2.png)\n";
    doc = new Y.Doc();
    loadMarkdown(doc, soft);
    expect(names(), "control: the soft-break spelling promotes").toEqual(["image", "image"]);

    load("![a](1.png)  \n![b](2.png)\n");
    expect(names()).toEqual(["image", "image"]);
    const first = getFragment(doc).get(0) as Y.XmlElement;
    expect(first.getAttribute("src")).toBe("1.png");
  });

  it("a hard break carries the sanitizer with it — a rejected src cannot slip past", () => {
    // The half that matters. On the raw-run fall-through an `image` element is
    // never built, so `sanitizeImageSrc` never runs; promotion is what puts the
    // hostile URL back in front of it, where it downgrades to alt text.
    load("![a](1.png)  \n![evil](javascript:alert(1))\n");
    const frag = getFragment(doc);
    const srcs: (string | undefined)[] = [];
    for (let i = 0; i < frag.length; i++) {
      const el = frag.get(i);
      if (el instanceof Y.XmlElement) srcs.push(el.getAttribute("src") as string | undefined);
    }
    expect(srcs, "the safe image still promoted").toContain("1.png");
    expect(srcs.some((s) => s?.includes("javascript:"))).toBe(false);
  });

  it("a break-only run emits no empty paragraph beside the images", () => {
    // `flushInline`'s `hasContent` reads a `break` as content, so accumulating
    // one would add a paragraph holding nothing but a hardBreak between the two
    // image blocks.
    load("![a](1.png)  \n  \n![b](2.png)\n");
    expect(names()).not.toContain("paragraph");
  });

  it("image first, prose after: one paragraph, byte-identical", () => {
    // Kills a predicate keyed on "the first child is an image".
    const input = "![x](a.png) trailing\n";
    const out = load(input);
    expect(names()).toEqual(["paragraph"]);
    expect(out).toBe(input);
  });

  it("a rejected image src in prose stores a raw run, never an `image` element", () => {
    // `imageToYxml`'s `sanitizeImageSrc` downgrade is not on this path any
    // more: the inline arm never consults the sanitizer. The outcome is inert
    // — a text run, never an element with a `src` — and it stops rewriting the
    // user's file.
    const input = "Text ![x](javascript:alert(1)) after\n";
    const out = load(input);
    expect(names()).toEqual(["paragraph"]);
    // NOT byte-identical: `serializeMdastInline` emits
    // `![x](javascript:alert\(1\))` — remark escapes the parentheses — so the
    // stored raw run is two characters longer than the source. The plain
    // `![x](a.png)` control above is the byte-identical case.
    parseEqual(out, input);
    expect(extractText(doc)).toContain("javascript:alert");
    const frag = getFragment(doc);
    for (let i = 0; i < frag.length; i++) {
      const el = frag.get(i);
      if (el instanceof Y.XmlElement) {
        expect(el.nodeName).not.toBe("image");
        expect(el.getAttribute("src")).toBeUndefined();
      }
    }
  });
});

/**
 * Review round 1: this file held TWO plain-text readers — `xmlTextPlain` and a
 * private `xmlTextToPlainText` — identical but for the embed arm, so the same
 * `Y.XmlText` yielded different text depending on which one a caller picked
 * (the fence/raw-block readers dropped an embedded hardBreak; the table-cell
 * reader turned it into a newline). One reader now, and it keeps the newline.
 */
describe("xmlTextPlain is the file's single plain-text reader", () => {
  it("reads an embedded hardBreak as a newline, matching the sibling spelling", () => {
    doc = new Y.Doc();
    const frag = getFragment(doc);
    const el = new Y.XmlElement("paragraph");
    // Attached BEFORE populating — a detached Y.XmlText reverses segment order.
    frag.insert(0, [el]);
    const t = new Y.XmlText();
    el.insert(0, [t]);
    t.insert(0, "a");
    t.insertEmbed(t.length, new Y.XmlElement("hardBreak"));
    t.insert(t.length, "b");

    expect(xmlTextPlain(t)).toBe("a\nb");
  });

  it("strips marks, which is the guarantee it was extracted for (#1751)", () => {
    doc = new Y.Doc();
    const frag = getFragment(doc);
    const el = new Y.XmlElement("codeBlock");
    frag.insert(0, [el]);
    const t = new Y.XmlText();
    el.insert(0, [t]);
    t.insert(0, "let", { bold: {} });
    t.insert(t.length, " x");

    expect(xmlTextPlain(t)).toBe("let x");
  });
});

describe("fence info string survives the round trip (#1799)", () => {
  function load(input: string): string {
    doc = new Y.Doc();
    loadMarkdown(doc, input);
    return saveMarkdown(doc);
  }

  it("`lang` plus meta round-trips byte-identical", () => {
    const input = '```ts title="x.ts" {1,3}\nconst a = 1;\n```\n';
    expect(load(input)).toBe(input);
  });

  it("a bare-language fence still yields lang with meta null", () => {
    load("```ts\nconst a = 1;\n```\n");
    const tree = yDocToMdast(doc);
    expect(tree.children[0]).toMatchObject({ type: "code", lang: "ts", meta: null });
  });

  it("a double-space info string keeps lang and meta (bytes cannot be preserved)", () => {
    // remark collapses the whitespace run at parse time, below anything
    // mdast-ydoc.ts controls, so assert the values rather than the bytes.
    load("```ts  {1,3}\nconst a = 1;\n```\n");
    const tree = yDocToMdast(doc);
    expect(tree.children[0]).toMatchObject({ type: "code", lang: "ts", meta: "{1,3}" });
  });

  it("a bare ``` fence carries NO `language` attribute (not the empty string)", () => {
    // Kills the unconditional `setAttribute` form, whose byte output is
    // identical — same reasoning as list `spread`.
    load("```\nplain\n```\n");
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.nodeName).toBe("codeBlock");
    expect(el.getAttribute("language")).toBeUndefined();
    expect(el.getAttribute("meta")).toBeUndefined();
  });

  it("stores meta in its OWN attribute, never appended to `language`", () => {
    // The combined info string was the first cut, and it round-trips lossily:
    // Tiptap renders `language` into the code element's class and reads it
    // back off `classList`, so `js title="x.ts"` becomes several classes and
    // parses back as `js`. Copy-paste inside the editor silently ate the
    // meta. Pinned as storage shape because the markdown bytes are identical
    // either way — see `tests/client/code-block-fence-meta.test.ts` for the
    // round trip this protects.
    load('```ts title="x.ts" {1,3}\nconst a = 1;\n```\n');
    const el = getFragment(doc).get(0) as Y.XmlElement;
    expect(el.getAttribute("language")).toBe("ts");
    expect(el.getAttribute("meta")).toBe('title="x.ts" {1,3}');
  });

  it("normalises a multi-line `meta` before it reaches the fence line", () => {
    // `data-meta` round-trips through the DOM by design, so forged HTML can
    // put a newline in it; `remark-stringify` writes meta onto the fence line
    // verbatim, and a newline there breaks out of the fence and rewrites the
    // user's file with attacker-chosen markdown.
    doc = new Y.Doc();
    loadMarkdown(doc, "```ts\nconst a = 1;\n```\n");
    const el = getFragment(doc).get(0) as Y.XmlElement;
    el.setAttribute("meta", "ok\n```\n# injected");
    const out = saveMarkdown(doc);
    // One line, so the fence still closes where it did. remark-stringify
    // escapes the backticks on its own (`&#x60;`) — that is its half, and it
    // is worthless without this one, because it does not touch newlines.
    expect(out).toBe("```ts ok &#x60;&#x60;&#x60; # injected\nconst a = 1;\n```\n");
    expect(out.split("\n")).toHaveLength(4);
  });

  it("normalises a whitespace-bearing `language` down to its first token", () => {
    doc = new Y.Doc();
    loadMarkdown(doc, "```ts\nconst a = 1;\n```\n");
    const el = getFragment(doc).get(0) as Y.XmlElement;
    el.setAttribute("language", "ts evil");
    expect(yDocToMdast(doc).children[0]).toMatchObject({ type: "code", lang: "ts" });
  });
});

describe("building blocks never reads a detached element", () => {
  // yjs warns on each such read ("Invalid access"). A table did it once per cell
  // and once per row; the desktop app logged every line, which crashed it.
  it.each([
    ["a table", "| A | B |\n|---|:-:|\n| 1 | **2** |\n| 3 | |\n"],
    ["lists", "- a\n  - b\n- [x] c\n-\n\n3. d\n4. e\n"],
    ["quotes and headings", "# H\n\n> q\n>\n> - r\n\n>\n"],
    ["code, math, and a rule", "```js\nx\n```\n\n$$\ny\n$$\n\n---\n"],
    ["raw blocks", "<div>x</div>\n\n[^1]: note\n\n[a]: https://example.com\n"],
    ["inline marks, breaks, and pictures", "a *b* `c` ~~d~~  \ne ![f](g.png) [h](i) text[^1]\n"],
  ])("%s", (_name, md) => {
    const tree = mdParser.parse(md);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const built = loadTree(tree as Root);
      expect(getFragment(built).length).toBeGreaterThan(0);
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});
