import { Editor, type JSONContent } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import { pictureItems, readWords } from "../../src/client/editor/extensions/picture-items";
import { PictureViewExtension } from "../../src/client/editor/extensions/picture-view";
import { PmdViewExtension } from "../../src/client/editor/extensions/pmd-view";
import { recheckPictures } from "../../src/client/editor/pictures/note-pictures";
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

const widthOf = (box: HTMLElement) => box.style.getPropertyValue("--picture-width");

/** Types `written` where the caret is. */
function type(editor: Editor, written: string): void {
  const { view } = editor;
  for (const c of written) {
    const { from, to } = view.state.selection;
    const plain = () => view.state.tr.insertText(c);
    if (!view.someProp("handleTextInput", (f) => f(view, from, to, c, plain))) {
      view.dispatch(plain());
    }
  }
}

let n = 0;
async function open(content: JSONContent[], format: string | (() => string) = "md") {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const getFormat = () => (typeof format === "string" ? format : format());
  const documentId = `view-${n++}`;
  const editor = new Editor({
    element,
    content: { type: "doc", content: [...content, p(text("The end."))] },
    extensions: [
      ...buildSchemaExtensions(),
      PmdViewExtension.configure({ getFormat }),
      PictureViewExtension.configure({ getFormat, documentId }),
    ],
  });
  editors.push(editor);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  await new Promise((r) => setTimeout(r, 60));
  const $ = (sel: string) => [...editor.view.dom.querySelectorAll<HTMLElement>(sel)];
  return { editor, $, documentId, items: () => pictureItems(editor.state.doc) };
}

it.each([
  ["a cat", { alt: "a cat" }],
  ["a cat|300", { alt: "a cat", w: 300 }],
  ["a|b|300x200", { alt: "a|b", w: 300, h: 200 }],
  ["|250", { alt: "", w: 250 }],
  ["250", { alt: "250" }],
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
      image("//example.com/n.png"),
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
    expect(boxes.map((b) => [widthOf(b), b.style.aspectRatio])).toEqual([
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

  it("is made anew when another plugin comes, as the images of before are let go", async () => {
    const { $, editor } = await open([image("a.png", "A"), p(raw("![b](b.png)"))]);
    const before = $("img");
    expect(before).toHaveLength(2);
    editor.registerPlugin(new Plugin({}));
    await new Promise((r) => setTimeout(r, 60));
    expect($("img")).toHaveLength(2);
    expect($("img").filter((img) => before.includes(img))).toEqual([]);
  });

  it("comes and goes with the kind of document, which a save under another name changes", async () => {
    let format = "txt";
    const { $, documentId } = await open([p(text("a ![[m.png]] b"))], () => format);
    expect([asked.length, $(".note-picture").length]).toEqual([0, 0]);
    for (const [now, shown] of [
      ["md", 1],
      ["txt", 0],
    ] as const) {
      format = now;
      recheckPictures(documentId);
      await vi.waitFor(() => expect($(".note-picture")).toHaveLength(shown));
    }
    expect(asked).toEqual([{ form: "name", text: "m.png" }]);
  });

  it("follows the words when they change", async () => {
    const { $, editor } = await open([image("a.png", "A")]);
    editor.commands.command(({ tr }) => !!tr.setNodeAttribute(0, "alt", "B|80"));
    expect($(".note-picture").map(widthOf)).toEqual(["80px"]);
    expect($("img")[0].getAttribute("alt")).toBe("B");
  });

  it("holds a picture in its own address to the same limits, in every document", async () => {
    const small = grayPng(80, 40);
    const large = grayPng(80, 40, 200_000);
    const huge = Buffer.from(small);
    huge.writeUInt32BE(60_000, 16);
    const data = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
    for (const format of ["md", "html"]) {
      const { $ } = await open(
        [
          image(data(small), "D|40"),
          image(data(huge), "H"),
          image("data:image/png;base64,AA*A", "B"),
          image("data:image/svg+xml;utf8,%3Csvg%3E", "S"),
          image("https://example.com/a/w.png?x=/y"),
          // Wrapped as a mail program does, where the first part of it would end within four.
          image(data(large).replace(/.{76}/g, "$&\n").replaceAll("+", "%2B"), "L"),
          image(`data:image/png;base64,${data(small).slice(22)}${"A".repeat(42_000_000)}`, "T"),
          image("a.png", "A"),
        ],
        format,
      );
      expect(widthOf($(".note-picture")[0])).toBe("40px");
      expect($("img").map((i) => i.getAttribute("alt"))).toEqual(
        format === "md" ? ["D", "L", "A"] : ["D", "L"],
      );
      expect($("img").some((i) => i.hasAttribute("src"))).toBe(false);
      expect($(".picture-note").map((e) => e.textContent)).toEqual([
        "H: picture too large to show",
        "B: picture can't be read",
        "S: not a PNG, JPEG, GIF, or WebP picture",
        "w.png: picture on the web, not loaded",
        "T: picture too large to show",
        ...(format === "md" ? [] : ["A: picture not shown in this kind of document"]),
      ]);
    }
    expect(asked.map((t) => t.text)).toEqual(["a.png"]);
  });
});

describe("one that is typed", () => {
  const typed = "![A|9](a.png)";
  const cases: [string, JSONContent[], number, string][] = [
    ["alone", [p()], 1, 'image, paragraph("on")'],
    ["after text", [p(text("x "))], 3, 'paragraph("x "), image, paragraph("on")'],
    ["in text", [p(text("x  y"))], 3, 'paragraph("x "), image, paragraph("on y")'],
    [
      "in a list",
      [{ type: "bulletList", content: [{ type: "listItem", content: [p()] }] }],
      3,
      'bulletList(listItem(image, paragraph("on")))',
    ],
  ];
  it.each(cases)("keeps the caret in text after it: %s", async (_name, content, at, read) => {
    const { editor } = await open(content);
    editor.commands.setTextSelection(at);
    type(editor, `${typed}on`);
    expect(editor.state.doc.toString()).toBe(`doc(${read}, paragraph("The end."))`);
  });
});
