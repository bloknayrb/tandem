/**
 * A save keeps the line end before what is kept as source (a tag, a footnote mark, a
 * picture), and never leaves the backslash of a hard break behind as text
 * (`src/server/file-io/line-starts.ts`).
 */
import type { PhrasingContent, Root, RootContent } from "mdast";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  loadMarkdown,
  loadMarkdownTree,
  mdParser,
  saveMarkdown,
  serializeMdast,
  type Writer,
} from "../../../src/server/file-io/markdown.js";
import { mdastToYDoc, yDocToMdast } from "../../../src/server/file-io/mdast-ydoc.js";
import { extractText } from "../../../src/server/mcp/document-model.js";

const open = (source: string): Y.Doc => {
  const doc = new Y.Doc();
  loadMarkdown(doc, source);
  return doc;
};
const save = (source: string): string => saveMarkdown(open(source));
/** What it holds, but for whether its lists are written with empty lines between blocks. */
const held = (doc: Y.Doc): string =>
  JSON.stringify(yDocToMdast(doc)).replaceAll('"spread":true', '"spread":false');

const text = (value: string): PhrasingContent => ({ type: "text", value });
/** Source, as it stands in the document: also what someone typed into a run of it. */
const source = (value: string): PhrasingContent => ({ type: "html", value });
const BR: PhrasingContent = { type: "break" };
const bold = (...children: PhrasingContent[]): PhrasingContent => ({ type: "strong", children });

const treeOf = (...children: PhrasingContent[]): Root => ({
  type: "root",
  children: [{ type: "paragraph", children }],
});
/** What is written for a document that holds exactly this. */
const written = (tree: Root): string => {
  const doc = new Y.Doc();
  mdastToYDoc(doc, tree);
  return saveMarkdown(doc);
};

describe("a line that starts with source stays a line", () => {
  const STARTS = {
    "a tag": ["<kbd>x</kbd> b", ""],
    "a closing tag": ["</kbd> b", ""],
    "a footnote mark": ["[^1] b", "\n[^1]: n\n"],
    "a picture": ["![p](u) b", ""],
    "a picture by reference": ["![p][r] b", "\n[r]: u\n"],
  };
  const LINES: Record<string, (line: string) => string> = {
    "after a line end": (s) => `a\n${s}\n`,
    "after a hard break": (s) => `a\\\n${s}\n`,
    "after bold text": (s) => `**a**\n${s}\n`,
    "two lines on": (s) => `a\nb\n${s}\n`,
    "in bold text": (s) => `**a\n${s}**\n`,
    "in a link": (s) => `[a\n${s.replace(/^\[\^1\]|^!.*[\])]/, "<i>y</i>")}](u)\n`,
    "in a quote": (s) => `> a\n> ${s}\n`,
    "in a list": (s) => `- a\n  ${s}\n`,
    "in a footnote": (s) => `x[^2]\n\n[^2]: a\n    ${s}\n`,
  };
  for (const [what, [start, rest]] of Object.entries(STARTS)) {
    it.each(Object.entries(LINES))(`${what} %s`, (_, line) => {
      const file = line(start) + rest;
      expect(save(file)).toBe(file);
    });
  }

  it("with CRLF", () => {
    expect(save("a\r\n<kbd>x</kbd>\\\r\n[^1]\r\n\r\n[^1]: n\r\n")).toBe(
      "a\r\n<kbd>x</kbd>\\\r\n[^1]\r\n\r\n[^1]: n\r\n",
    );
  });

  it("a picture alone on its line beside text", () => {
    expect(save("a\n![p](u)\nb\n")).toBe("a\n![p](u)\nb\n");
  });

  it("between a formula and a tag", () => {
    const file = "a $$x$$\\\n<kbd>x</kbd> $5\n";
    expect(save(file)).toBe(file);
  });
});

describe("source that would leave the paragraph is joined to the line above", () => {
  const BEFORE = [
    [text("a\n")],
    [text("a"), BR],
    [text("a\n\n")],
    [text("a\n"), BR],
    [text("a"), BR, BR],
    [text("a"), BR, text("\n")],
  ];
  it.each([
    "<div>",
    "<div",
    "</p>",
    "<!-- c -->",
    "<?x",
    "<script>",
    "- x",
    "# x",
    "===",
    "---",
    "```",
    "> x",
    "1. x",
    "| x",
    "[^1]: x",
  ])("%j", (value) => {
    for (const before of BEFORE) {
      const saved = written(treeOf(...before, source(value), text(" b")));
      const back = mdParser.parse(saved);
      expect(back.children.map((n) => n.type)).toEqual(["paragraph"]);
      const shown = extractText(open(saved));
      expect(shown.replace(/\s+/g, " ")).toBe(`a ${value} b`.replace(/\s+/g, " "));
    }
  });

  it("a footnote mark and the colon typed after it", () => {
    const saved = written({
      type: "root",
      children: [
        ...treeOf(text("a\n"), source("[^1]"), text(": b")).children,
        { type: "html", value: "[^1]: n" } as RootContent,
      ],
    });
    expect(saved).toContain("a [^1]: b");
    expect(save(saved)).toBe(saved);
  });

  it("a tag that two runs and the text between them spell", () => {
    expect(written(treeOf(text("a\n"), source("<d"), text("i"), source("v> b")))).toBe(
      "a <div> b\n",
    );
  });

  // Left when what stood before the tag is deleted. Alone on the first line, it starts a block.
  it.each([
    ["a tag", [source("<kbd>"), text("x")], "<i> <kbd>x\n"],
    ["text", [text("x")], "<i> x\n"],
    ["bold text", [bold(text("x"))], "<i> **x**\n"],
  ])("%s after a tag alone on the first line", (_, rest, file) => {
    expect(written(treeOf(source("<i>"), text("\n"), ...rest))).toBe(file);
  });

  it("where the line above is empty, which would end the paragraph", () => {
    for (const before of [[text("a\n\n")], [text("a\n  \n")], [text("a"), BR, text("\n")]]) {
      const saved = written(treeOf(...before, source("<kbd>"), text("x")));
      expect(mdParser.parse(saved).children, saved).toHaveLength(1);
    }
  });
});

describe("Shift+Enter at the end of a wrapped line", () => {
  it.each<[PhrasingContent[], string]>([
    [[text("One"), BR, text("\ntwo.")], "One\\\n\\\ntwo.\n"],
    [[text("One"), BR, text("\n"), source("<kbd>"), text("x")], "One\\\n\\\n<kbd>x\n"],
    [[text("One"), BR, text("\n"), source("[^1]")], "One\\\n\\\n[^1]\n"],
    [[text("One"), BR, text("\n"), bold(text("two"))], "One\\\n\\\n**two**\n"],
    [[bold(text("One")), BR, bold(text("\ntwo"))], "**One\\\n\\\ntwo**\n"],
    [[text("One"), BR, bold(text("\ntwo"))], "One\\\n\\\n**two**\n"],
  ])("%j", (children, saved) => {
    expect(written(treeOf(...children))).toBe(saved);
    const [before, after] = [treeOf(...children), yDocToMdast(open(saved))].map((tree) => {
      const doc = new Y.Doc();
      mdastToYDoc(doc, tree);
      return extractText(doc);
    });
    expect(after).toHaveLength(before.length);
    expect(save(saved)).toBe(saved);
  });

  it("keeps a link with nothing but a line end in it", () => {
    const link: PhrasingContent = { type: "link", url: "u", children: [text("\n")] };
    expect(written(treeOf(text("a"), BR, link, text("b")))).toContain("](u)");
  });

  it("an empty line in plain text still comes back as two paragraphs", () => {
    expect(written(treeOf(text("a\n\nb")))).toBe("a\n\nb\n");
  });
});

describe("a hard break that cannot be one leaves a space, not a backslash", () => {
  it.each<[string, PhrasingContent[], string]>([
    ["at the end", [text("a"), BR], "a&#x20;\n"],
    ["twice at the end", [text("a"), BR, BR], "a\\\n&#x20;\n"],
    ["with a line end after it", [text("a"), BR, text("\n")], "a\\\n&#x20;\n"],
    ["alone", [BR], "&#x20;\n"],
    ["at the end of bold text", [bold(text("a"), BR)], "**a**&#x20;\n"],
    ["after a tag", [text("a "), source("<br>"), BR], "a <br>&#x20;\n"],
  ])("%s", (_, children, saved) => {
    expect(written(treeOf(...children))).toBe(saved);
    expect(save(saved)).toBe(saved);
  });

  it("but a line end at the end of plain text is no break", () => {
    expect(written(treeOf(text("a\n"))).trim()).toBe("a");
  });

  it("in an empty task, which stays a task", () => {
    const saved = written({
      type: "root",
      children: [
        {
          type: "list",
          ordered: false,
          spread: false,
          children: [
            { type: "listItem", checked: false, spread: false, children: treeOf(BR).children },
          ],
        } as RootContent,
      ],
    });
    expect(saved).toBe("- [ ] &#x20;\n");
  });
});

it.each<[PhrasingContent[], string]>([
  [[BR], "![p](u)&#x20;\n"],
  [[BR, source("![q](u)")], "![p](u)\\\n![q](u)\n"],
  [[text("\n"), source("![q](u)")], "![p](u)\n![q](u)\n"],
])("pictures with nothing else in the paragraph: %j", (rest, saved) => {
  expect(written(treeOf(source("![p](u)"), ...rest))).toBe(saved);
});

it("a line end on an empty line before a tag keeps its length", () => {
  for (const before of [[text("a\n\n")], [text("a"), BR, text("\n")]]) {
    const saved = written(treeOf(...before, source("<kbd>"), text("x")));
    expect(extractText(open(saved))).toHaveLength("a\n\n<kbd>x".length);
  }
});

it("writing a tree leaves it as it was", () => {
  const tree = treeOf(text("a\n"), source("<i>"), BR, source("<div>"), text("b"), BR, text("\n"));
  const before = structuredClone(tree);
  const first = serializeMdast(tree);
  expect(tree).toEqual(before);
  expect(serializeMdast(tree)).toBe(first);
});

it("a break at the end of bold text before more text comes out of it", () => {
  expect(written(treeOf(bold(text("a"), BR), text("b")))).toBe("**a**\\\nb\n");
});

it("a name that is an address is read as 1.6.2 read it: as text", () => {
  const file = "See [[logo@2x.png]] here.\n";
  const doc = new Y.Doc();
  loadMarkdownTree(doc, file, mdParser.parse(file), { as: "1.6.2" });
  expect(held(doc)).toBe(held(open(file)));
});

it("an older version is read as it wrote: with the lines joined", () => {
  const file = "x[^1] [t\n<i>y</i>][r]\n\n[^1]: a\n    <kbd>x</kbd>\n\n[r]: u\n";
  const reading = (as: Writer): string => {
    const doc = new Y.Doc();
    loadMarkdownTree(doc, file, mdParser.parse(file), { as });
    return JSON.stringify(yDocToMdast(doc));
  };
  expect(reading("1.6.2")).toContain("a <kbd>");
  expect(reading("1.6.2")).toContain("t <i>");
  expect(reading("now")).toMatch(/a\\n *<kbd>/);
  expect(reading("now")).toContain("t\\n<i>");
});

describe("a hard break at the end of a callout's first line", () => {
  const callout = (...children: PhrasingContent[]): Root => ({
    type: "root",
    children: [{ type: "blockquote", children: [{ type: "paragraph", children }] }],
  });

  it.each([
    ["> [!note]  \n> Body\n", "> [!note]\n> Body\n"],
    ["> [!note]\\\n> Body\n", "> [!note]\n> Body\n"],
    ["> [!tip]- A **b**  \n> Body\\\n> more\n", "> [!tip]- A **b**\n> Body\\\n> more\n"],
    ["> [!note] **a\\\n> b** c\n", "> [!note] **a\n> b** c\n"],
    ["> - > [!note]\\\n>   > x\n", "> - > [!note]\n>   > x\n"],
  ])("is a plain line end: %j", (file, saved) => {
    expect(save(file)).toBe(saved);
    expect(extractText(open(saved))).toBe(extractText(open(file)));
  });

  it.each([
    "> Note\\\n> Body\n",
    "> [!note]Body\\\n> x\n",
    "> [!note] Title\n> a\\\n> b\n",
    "> `[!note]`\\\n> Body\n",
    "[!note]\\\nBody\n",
  ])("stays one in %j", (file) => {
    expect(save(file)).toBe(file);
  });

  it("is as long as it was, whatever follows", () => {
    const after = [
      [text("# x")],
      [text("- x")],
      [source("<kbd>k</kbd>")],
      [source("<div>")],
      [BR, text("x")],
      [text("\nx")],
      [text("===")],
    ];
    for (const rest of after) {
      const tree = callout(text("[!note] T"), BR, ...rest);
      const was = structuredClone(tree);
      const doc = new Y.Doc();
      mdastToYDoc(doc, tree);
      const saved = saveMarkdown(doc);
      expect(extractText(open(saved)), saved).toHaveLength(extractText(doc).length);
      expect(mdParser.parse(saved).children[0]).toMatchObject({
        type: "blockquote",
        children: [{ type: "paragraph" }],
      });
      serializeMdast(tree);
      expect(tree).toEqual(was);
    }
  });
});

describe("random paragraphs", () => {
  let seed = 11;
  const pick = <T>(from: readonly T[]): T => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return from[(seed >> 8) % from.length];
  };
  const some = <T>(from: readonly T[], most: number): T[] =>
    Array.from({ length: 1 + pick([...Array(most).keys()]) }, () => pick(from));

  it("from a file hold the same after a save", () => {
    const pieces = ["a", "b ", "\n", "\n", "\\\n", "<i>", "</i>", "[^1]", "![p](u)", "**b", ":"];
    const prefix = ["", "> ", "- ", "> [!note] "];
    for (let i = 0; i < 500; i++) {
      const lead = pick(prefix);
      const body = `w${some(pieces, 9).join("")}w`.replaceAll("\n", `\n${lead && "  "}`);
      const file = `${lead}${body}\n\n[^1]: n\n`;
      const doc = open(file);
      const again = open(saveMarkdown(doc));
      // Blanks at a line's start and end are not text in Markdown. A callout's first break
      // is a line end after a save.
      const read = lead.includes("!") ? extractText : held;
      expect(read(again), JSON.stringify(file)).toBe(read(doc));
    }
  });

  it("built in the editor stay one paragraph", () => {
    const values = ["<i>", "<div>", "<!--", "- x", "# x", "[^1]", "[^1]: x", "![p](u)", "==="];
    const node = (): PhrasingContent =>
      pick([
        () => text(pick(["a", "a\n", ": b", " ", "b "])),
        () => source(pick(values)),
        () => BR,
        () => bold(text(pick(["a", "a\n"])), source(pick(values)), text("z")),
      ])();
    for (let i = 0; i < 500; i++) {
      const first = pick([[text("w")], [source("<i>"), text("\n"), text("w")], [source("<i>")]]);
      const tree = treeOf(...first, ...Array.from({ length: pick([1, 2, 3, 4, 5]) }, node));
      const saved = written(tree);
      const shape = JSON.stringify(tree.children);
      expect(
        mdParser.parse(saved).children.map((n) => n.type),
        `${shape} ${JSON.stringify(saved)}`,
      ).toEqual(["paragraph"]);
    }
  });
});
