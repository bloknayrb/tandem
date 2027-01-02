import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { pictureItems, readWords } from "../../src/client/editor/extensions/picture-items";
import { PictureViewExtension } from "../../src/client/editor/extensions/picture-view";
import { PmdViewExtension } from "../../src/client/editor/extensions/pmd-view";
import type { PictureTarget } from "../../src/shared/note-pictures";
import { grayPng } from "../helpers/png";

/** What is a picture, and what stands in the page for it. How it looks is `note-pictures.spec.ts`'s. */

const editors: Editor[] = [];
let asked: PictureTarget[];
beforeEach(() => {
  asked = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const { targets } = JSON.parse(init.body) as { targets: PictureTarget[] };
    asked.push(...targets);
    const data = targets.map(({ text }) =>
      text.startsWith("no")
        ? { reason: "missing" }
        : { at: "/x", v: "1", type: "image/png", w: 200, h: 100 },
    );
    return { json: async () => ({ data }) };
  });
});
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const raw = (text: string, ...more: string[]): JSONContent => ({
  type: "text",
  text,
  marks: ["rawMarkdown", ...more].map((type) => ({ type })),
});
const text = (t: string, ...marks: string[]): JSONContent => ({
  type: "text",
  text: t,
  marks: marks.map((type) => ({ type })),
});
const p = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", content });
const image = (src: string, alt = ""): JSONContent => ({ type: "image", attrs: { src, alt } });

let n = 0;
async function open(content: JSONContent[], format = "md") {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const getFormat = () => format;
  const editor = new Editor({
    element,
    content: { type: "doc", content: [...content, p(text("The end."))] },
    extensions: [
      ...buildSchemaExtensions(),
      PmdViewExtension.configure({ getFormat }),
      PictureViewExtension.configure({ getFormat, documentId: `view-${n++}` }),
    ],
  });
  editors.push(editor);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  await new Promise((r) => setTimeout(r, 60));
  const $ = (sel: string) => [...editor.view.dom.querySelectorAll<HTMLElement>(sel)];
  return { editor, $, items: () => pictureItems(editor.state.doc) };
}

it.each([
  ["a cat", { alt: "a cat" }],
  ["a cat|300", { alt: "a cat", w: 300 }],
  ["a|b|300x200", { alt: "a|b", w: 300, h: 200 }],
  ["250", { alt: "", w: 250 }],
  ["|0", { alt: "|0" }],
  ["a|12345", { alt: "a|12345" }],
  ["2024 trip", { alt: "2024 trip" }],
])("reads the words %j", (words, read) => {
  expect(readWords(words)).toEqual(read);
});

describe("what is a picture", () => {
  it("is each form one is loaded as, in order, and no other text", async () => {
    const { items } = await open([
      image("a.png", "A|50"),
      p(
        text("x "),
        raw('![b\\_c](<b c.png> "t")'),
        text(" ![[sub/d.png|e|40]] ![[note]] ![[f.svg]] "),
        text("![[g.png]]", "code"),
        raw("<b title='![h](h.png)'>"),
        raw("![i](i.png)", "bold"),
      ),
      { type: "paragraph", attrs: { markdownRaw: true }, content: [text("![j](<j k.png>)")] },
      { type: "paragraph", attrs: { markdownRaw: true }, content: [text("[k]: ![k](k.png)")] },
      {
        type: "paragraph",
        attrs: { markdownRaw: true, markdownFrontmatter: true },
        content: [text("![l](l.png)")],
      },
      { type: "codeBlock", content: [{ type: "text", text: "![[m.png]]" }] },
      image("https://example.com/n.png"),
      image("data:image/png;base64,AAAA"),
    ]);
    const path = (t: string) => ({ form: "path", text: t });
    expect(items().map((it) => [it.target, it.alt, it.w])).toEqual([
      [path("a.png"), "A", 50],
      [path("b c.png"), "b_c", undefined],
      [{ form: "name", text: "sub/d.png" }, "e", 40],
      [path("i.png"), "i", undefined],
      [path("j k.png"), "j", undefined],
      ["web", "", undefined],
      ["inside", "", undefined],
    ]);
    expect(items()[3].marks.map((m) => m.type.name)).toEqual(["bold"]);
  });
});

describe("what stands for it", () => {
  it("is a box of its size, or the reason, and never the document's address", async () => {
    const { $, editor } = await open([
      image("a.png", "A"),
      image("no.png", "N"),
      image("https://example.com/w.png", "W"),
      p(text("In "), raw("![b|50](b.png)"), text(" a line ![[no such.png]]")),
    ]);
    const boxes = $(".note-picture");
    expect(boxes.map((b) => [b.style.width, b.style.aspectRatio])).toEqual([
      ["200px", "200 / 100"],
      ["50px", "50 / 25"],
    ]);
    expect($(".note-picture img").map((i) => i.getAttribute("alt"))).toEqual(["A", "b"]);
    expect($("img").filter((i) => i.hasAttribute("src"))).toEqual([]);
    expect($(".picture-note").map((e) => e.textContent)).toEqual([
      "N: picture not found",
      "W: picture on the web, not loaded",
      "no such.png: picture not found",
    ]);
    expect(asked.map((t) => t.text)).toEqual(["a.png", "no.png", "b.png", "no such.png"]);
    // A copy takes the picture as Markdown has it.
    expect(editor.getHTML()).toContain('src="a.png"');
  });

  it("follows the words when they change", async () => {
    const { $, editor } = await open([image("a.png", "A")]);
    editor.commands.command(({ tr }) => !!tr.setNodeAttribute(0, "alt", "B|80"));
    expect($(".note-picture").map((b) => b.style.width)).toEqual(["80px"]);
    expect($("img")[0].getAttribute("alt")).toBe("B");
  });

  it("holds a picture in its own address to the same limits, in every document", async () => {
    const small = grayPng(80, 40);
    const huge = Buffer.from(small);
    huge.writeUInt32BE(60_000, 16);
    const data = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
    for (const format of ["md", "html"]) {
      const { $ } = await open(
        [
          image(data(small), "D|40"),
          image(data(huge), "H"),
          image("data:image/png;base64,AA*A", "B"),
          image("a.png", "A"),
        ],
        format,
      );
      expect($(".note-picture")[0].style.width).toBe("40px");
      expect($("img").some((i) => i.hasAttribute("src"))).toBe(false);
      expect($(".picture-note").map((e) => e.textContent)).toEqual([
        "H: picture too large to show",
        "B: picture can't be read",
        ...(format === "md" ? [] : ["A: picture not shown in this kind of document"]),
      ]);
    }
    expect(asked.map((t) => t.text)).toEqual(["a.png"]);
  });
});
