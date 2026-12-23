import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { looksLikeMarkdown, markdownToSlice } from "../../src/client/editor/utils/markdown-paste";
import { xmlTextPlain } from "../../src/server/file-io/mdast-ydoc";
import { makeMarkdownDoc } from "../helpers/ydoc-factory";

/**
 * A pasted formula has to come out as the file loader would have read it, or
 * the first save damages it. The paste parser is markdown-it and the loader is
 * remark; both ask `shared/math/scan.ts` what a formula is.
 */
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

interface Leaf {
  type: string;
  text: string;
  language: unknown;
  mathFence: unknown;
}

function pasted(md: string): Leaf[] {
  const out: Leaf[] = [];
  const slice = markdownToSlice(md, editor.state.schema);
  slice?.content.descendants((node) => {
    if (!node.isTextblock) return true;
    out.push({
      type: node.type.name,
      text: node.textContent,
      language: node.attrs.language ?? null,
      mathFence: node.attrs.mathFence ?? null,
    });
    return false;
  });
  return out;
}

function loaded(md: string): Leaf[] {
  const doc = makeMarkdownDoc(md);
  const out: Leaf[] = [];
  const walk = (el: Y.XmlFragment | Y.XmlElement): void => {
    for (const child of el.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      const kids = child.toArray();
      if (kids.some((k) => k instanceof Y.XmlText) || kids.length === 0) {
        out.push({
          type: child.nodeName,
          text: kids.map((k) => (k instanceof Y.XmlText ? xmlTextPlain(k) : "")).join(""),
          language: child.getAttribute("language") ?? null,
          mathFence: child.getAttribute("mathFence") ?? null,
        });
      } else walk(child);
    }
  };
  walk(doc.getXmlFragment("default"));
  return out;
}

describe("pasting math", () => {
  it.each([
    ["inline escapes", "Let $\\{x\\}$ and $a\\,b$ be **sets**."],
    ["inline emphasis characters", "So $x_{a} * y_{b} * z$ and *this*."],
    ["a price stays a price", "It costs $5 or *maybe* $6."],
    ["GitHub's backtick form", "Take $`a_b`$ here."],
    ["a fenced block", "Before\n\n$$\n\\begin{pmatrix} a \\\\ b \\end{pmatrix}\n$$\n\nAfter"],
    ["a one-line block", "$$x^2$$"],
    ["a block holding what looks like a list", "$$\nx\n- z\n+ w\n$$"],
    ["a block in a list item", "- one\n\n  $$\n  x\n  $$\n- two"],
    ["a block in a quote", "> $$\n> a_b\n> $$\n>\n> after"],
    ["a block straight after text", "Text\n$$\nx\n$$\nmore"],
    ["a formula over two lines", "So $a_b\n+ c_d$ *holds*."],
    ["an address in a formula", "**See** $\\href{https://a.example}{x}$ and $a@b.co$."],
    ["an unclosed block", "$$\nx\n\n- y"],
    ["indented four spaces", "# Code\n\n    $$\n    x\n    $$"],
    ["inside code", "`$a\\,b$` and\n\n```\n$$\nx\n$$\n```"],
  ])("%s reads as the file loader reads it", (_name, md) => {
    // A wrapped line pastes as a space; the loader keeps the line break. Inside
    // a code block or a formula both keep it.
    const spaced = (leaves: Leaf[]) =>
      leaves.map((l) => (l.type === "codeBlock" ? l : { ...l, text: l.text.replace(/\n/g, " ") }));
    expect(spaced(pasted(md))).toEqual(spaced(loaded(md)));
  });

  it("a formula keeps its line ends and gets no link", () => {
    // As a space, the line end would let the comment swallow what follows it.
    expect(pasted("**A** $a % why\n= b$ c").map((l) => l.text)).toEqual(["A $a % why\n= b$ c"]);
    const slice = markdownToSlice("**A** $\\href{https://a.example}{x}$", editor.state.schema);
    slice?.content.descendants((node) => {
      expect(node.marks.map((m) => m.type.name)).not.toContain("link");
    });
    expect(slice?.content.textBetween(0, slice.content.size)).toContain("https://a.example");
  });

  it("an escaped dollar stays escaped where it would make a formula", () => {
    const raw = (md: string): string[] => {
      const out: string[] = [];
      markdownToSlice(md, editor.state.schema)?.content.descendants((node) => {
        if (node.isText && node.marks.some((m) => m.type.name === "rawMarkdown"))
          out.push(node.text ?? "");
      });
      return out;
    };
    for (const md of [
      "**A** \\$x\\$ b",
      "**A** \\$x$ b",
      "**A** &#36;x&#36; b",
      "**A** \\$x\ny\\$ b",
      "**A** $a$ and \\$b\\$",
    ]) {
      expect(raw(md)).toEqual(["\\$"]);
      expect(pasted(md).map((l) => l.text)).toEqual(
        loaded(md).map((l) => l.text.replace(/\n/g, " ")),
      );
    }
    expect(raw("**A** costs \\$5")).toEqual([]);
  });

  it("a format without math keeps the dollars as text", () => {
    for (const format of ["pmd", "txt"]) {
      const slice = markdownToSlice("# H\n\n$$\nx\n$$", editor.state.schema, format);
      expect(slice?.content.textBetween(0, slice.content.size, "|")).toBe("H|$$ x $$");
    }
  });

  it("two `$$` that make no block leave ordinary text alone", () => {
    expect(looksLikeMarkdown("$$ is my label\n\nand it ends in $$")).toBe(false);
  });

  it("a paste full of blocks takes time in proportion to its length", () => {
    const md = "text\n\n$$\nx+y\n$$\n\n".repeat(2500);
    const start = performance.now();
    expect(pasted(md)).toHaveLength(5000);
    expect(looksLikeMarkdown("$$a\n".repeat(25_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(4000);
  });

  it("a `$$` block alone is Markdown, so its lines are not split into paragraphs", () => {
    expect(looksLikeMarkdown("$$\nx = 1\n$$")).toBe(true);
    expect(looksLikeMarkdown("$$x = 1$$")).toBe(true);
    expect(looksLikeMarkdown("It costs $5, not $$$.")).toBe(false);
  });
});
