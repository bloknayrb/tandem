import { Editor, type JSONContent } from "@tiptap/core";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import {
  HeadingCollapseExtension,
  headingCollapseKey,
} from "../../src/client/editor/extensions/heading-collapse";
import { findBreaks } from "../../src/client/editor/extensions/pmd-breaks";
import { PmdViewExtension, pmdViewKey } from "../../src/client/editor/extensions/pmd-view";
import { headingText } from "../../src/client/utils/headings";
import type { ImageLookup, ImageState } from "../../src/client/utils/pmd-assets";
import { readBreakRules } from "../../src/server/file-io/pmd/view-data";
import { DEFAULT_BREAK_RULES, type PmdViewData } from "../../src/shared/pmd/view-data";

/**
 * The `.pmd` view layer (pmd-render plan, PR A): it draws over the source and
 * never writes the document. Each case runs against the document as the
 * reader builds it: marker lines as `markdownHtml` paragraphs, inline
 * constructs and heading ids as `rawMarkdown` runs.
 */

const editors: Editor[] = [];

const raw = (text: string): JSONContent => ({
  type: "text",
  text,
  marks: [{ type: "rawMarkdown" }],
});
const txt = (text: string): JSONContent => ({ type: "text", text });
const marker = (text: string): JSONContent => ({
  type: "paragraph",
  attrs: { markdownHtml: true },
  content: [txt(text)],
});
const para = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", content });
const heading = (level: number, ...content: JSONContent[]): JSONContent => ({
  type: "heading",
  attrs: { level },
  content,
});

function makeEditor(content: JSONContent[], format = "pmd", collapse = false) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    content: { type: "doc", content },
    extensions: [
      ...buildSchemaExtensions(),
      PmdViewExtension.configure({ getFormat: () => format }),
      ...(collapse ? [HeadingCollapseExtension.configure({ filePath: null })] : []),
    ],
  });
  editors.push(editor);
  return editor;
}

function setData(editor: Editor, data: PmdViewData) {
  editor.view.dispatch(editor.state.tr.setMeta(pmdViewKey, { data }));
}

afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const DOC = [
  heading(1, txt("Title")),
  para(txt("Intro.")),
  heading(2, txt("Why "), raw("{#why .big}")),
  para(txt("Name: "), raw(":field{name=full-name}")),
  para(raw(":check{name=terms}"), txt(" I accept.")),
  para(
    raw(":choice{name=size value=s}"),
    txt(" small "),
    raw(":choice{name=size value=l}"),
    txt(" large"),
  ),
  marker("::: note {#n1}"),
  para(txt("Inside.")),
  marker(":::"),
  marker(":: page-break"),
  para(txt("End.")),
];

describe("style page breaks", () => {
  it("draws a new sheet where the style breaks, and none with only the default sheet", () => {
    const editor = makeEditor(DOC);
    expect(editor.view.dom.querySelectorAll(".pmd-sheet-gap")).toHaveLength(0);
    setData(editor, {
      breaks: readBreakRules("#why { break-before: page }\nnote { break-after: page }"),
      form: {},
    });
    const gaps = editor.view.dom.querySelectorAll(".pmd-sheet-gap");
    expect(gaps).toHaveLength(2);
    expect(gaps[0].nextElementSibling?.tagName).toBe("H2");
    expect(gaps[1].previousElementSibling?.textContent).toBe(":::");
  });

  it("matches a heading's classes and a directive's ancestors", () => {
    const editor = makeEditor(DOC);
    const b = findBreaks(
      editor.state.doc,
      readBreakRules("h2.big { break-before: page }\nnote p { break-after: page }"),
    );
    const h2 = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize;
    expect(b.gaps.has(h2)).toBe(true);
    expect(b.gaps.size).toBe(2);
  });

  it("lets the style turn a page-break leaf off, and draws it as a plain leaf", () => {
    const editor = makeEditor(DOC);
    expect(editor.view.dom.querySelector(".pmd-page-break")).not.toBeNull();
    setData(editor, { breaks: readBreakRules("page-break { break-before: auto }"), form: {} });
    expect(editor.view.dom.querySelector(".pmd-page-break")).toBeNull();
    expect(editor.view.dom.querySelectorAll(".pmd-leaf")).toHaveLength(1);
  });

  it("never draws a break at the start of the body", () => {
    const editor = makeEditor(DOC);
    expect(
      findBreaks(editor.state.doc, readBreakRules("h1 { break-before: page }")).gaps.size,
    ).toBe(0);
  });

  it("draws no sheet inside a section the user has collapsed", () => {
    const editor = makeEditor(
      [
        heading(2, txt("Part")),
        heading(3, txt("One")),
        para(txt("a")),
        heading(3, txt("Two")),
        para(txt("b")),
        heading(2, txt("Next")),
        para(txt("c")),
      ],
      "pmd",
      true,
    );
    setData(editor, { breaks: readBreakRules("h3 { break-before: page }"), form: {} });
    expect(editor.view.dom.querySelectorAll(".pmd-sheet-gap")).toHaveLength(2);
    const hash = headingCollapseKey.getState(editor.state)?.headings[0].hash as string;
    editor.view.dispatch(editor.state.tr.setMeta(headingCollapseKey, { type: "toggle", hash }));
    expect(editor.view.dom.querySelectorAll(".pmd-sheet-gap")).toHaveLength(0);
  });

  it("does not count a directive's marker line as text before a break", () => {
    const editor = makeEditor([
      marker("::: cover"),
      heading(1, txt("Title")),
      marker(":::"),
      para(txt("Body.")),
    ]);
    const gaps = findBreaks(
      editor.state.doc,
      readBreakRules("cover h1 { break-before: page }"),
    ).gaps;
    expect(gaps.size).toBe(0);
  });

  it("never draws a break with no text before or after it, inside a wrapper too", () => {
    const editor = makeEditor([
      { type: "blockquote", content: [para(txt("Quoted."))] },
      para(txt("After.")),
    ]);
    // `blockquote p` breaks before at 1, inside the wrapper but still before any
    // text; `p` breaks after the last paragraph, at the body's end.
    const rules = readBreakRules("blockquote p { break-before: page }\np { break-after: page }");
    const gaps = findBreaks(editor.state.doc, rules).gaps;
    // Only the quoted paragraph's own break-after is left: text follows it.
    expect([...gaps]).toEqual([editor.state.doc.child(0).nodeSize - 1]);
  });
});

describe("form values", () => {
  it("shows a field's text, ticks a check by yes and a choice by its value", () => {
    const editor = makeEditor(DOC);
    setData(editor, {
      breaks: [...DEFAULT_BREAK_RULES],
      form: { "full-name": "Ada Lovelace", terms: "yes", size: "l" },
    });
    const dom = editor.view.dom;
    expect(dom.querySelector('.pmd-field-field[data-pmd-field="full-name"]')?.textContent).toBe(
      "Ada Lovelace",
    );
    expect(dom.querySelector(".pmd-field-check")?.hasAttribute("data-on")).toBe(true);
    const choices = [...dom.querySelectorAll(".pmd-field-choice")];
    expect(choices.map((c) => c.getAttribute("aria-checked"))).toEqual(["false", "true"]);
  });

  it("never reads a value a field's name finds on Object's prototype", () => {
    const editor = makeEditor([
      para(txt("A "), raw(":field{name=constructor}"), txt(" B "), raw(":check{name=toString}")),
    ]);
    setData(editor, { breaks: [...DEFAULT_BREAK_RULES], form: {} });
    expect(editor.view.dom.querySelector(".pmd-field-field")?.textContent).toBe("");
    expect(editor.view.dom.querySelector(".pmd-field-check")?.hasAttribute("data-on")).toBe(false);
  });

  it("draws empty fields with no form section", () => {
    const editor = makeEditor(DOC);
    expect(editor.view.dom.querySelector(".pmd-field-field")?.textContent).toBe("");
    expect(editor.view.dom.querySelector(".pmd-field-check")?.hasAttribute("data-on")).toBe(false);
  });
});

describe("ids and the outline", () => {
  it("marks a heading and a directive with their ids, never as a DOM id", () => {
    const editor = makeEditor(DOC);
    expect(editor.view.dom.querySelector('[data-pmd-id="why"]')?.tagName).toBe("H2");
    expect(editor.view.dom.querySelector('[data-pmd-id="n1"]')?.textContent).toBe("::: note {#n1}");
    expect(editor.view.dom.querySelector("#why")).toBeNull();
  });

  it("shows a heading that is nothing but its attribute block, so the caret can reach it", () => {
    const editor = makeEditor([para(txt("x")), heading(1, raw("{.cover}"))]);
    editor.commands.setTextSelection(1);
    const h1 = editor.view.dom.querySelector("h1");
    expect(h1?.querySelector(".pmd-hide")).toBeNull();
    expect(headingText(editor.state.doc.child(1))).toBe("{.cover}");
  });

  it("leaves a heading's attribute block out of its outline text", () => {
    const editor = makeEditor(DOC);
    expect(headingText(editor.state.doc.child(2))).toBe("Why");
    expect(headingText(editor.state.doc.child(0))).toBe("Title");
  });
});

describe("the held reveal", () => {
  it("follows its construct through an edit made while the mouse is down", () => {
    const editor = makeEditor([para(txt("ab "), raw(":mark[hi]"))]);
    editor.commands.setTextSelection(6);
    editor.view.dispatch(editor.state.tr.setMeta(pmdViewKey, { held: true }));
    editor.view.dispatch(editor.state.tr.insertText("XYZ", 1));
    expect(editor.view.dom.querySelector(".pmd-source")?.textContent).toBe(":mark[hi]");
  });

  it("keeps its place through a remote sync that replaces the whole document", () => {
    const editor = makeEditor([para(txt("ab "), raw(":mark[hi]"))]);
    editor.commands.setTextSelection(6);
    editor.view.dispatch(editor.state.tr.setMeta(pmdViewKey, { ime: true }));
    const doc = editor.state.doc;
    const tr = editor.state.tr.replaceWith(0, doc.content.size, doc.content);
    editor.view.dispatch(tr.setMeta(ySyncPluginKey, { isChangeOrigin: true }));
    expect(pmdViewKey.getState(editor.state)?.reveal).toEqual({ from: 6, to: 6 });
    expect(editor.view.dom.querySelector(".pmd-source")?.textContent).toBe(":mark[hi]");
  });

  it("is not released by another control's blur, only by the window's", () => {
    const editor = makeEditor([para(txt("ab "), raw(":mark[hi]"))]);
    const input = document.createElement("input");
    document.body.appendChild(input);
    editor.view.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("blur"));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(true);
    window.dispatchEvent(new FocusEvent("blur"));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(false);
  });

  it("drops its window listeners when the editor is destroyed mid-press", async () => {
    const editor = makeEditor([para(txt("ab "), raw(":mark[hi]"))]);
    const removed: string[] = [];
    const spy = vi.spyOn(window, "removeEventListener").mockImplementation(function (
      this: Window,
      type: string,
    ) {
      removed.push(type);
    } as never);
    editor.view.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    editor.destroy();
    await Promise.resolve();
    spy.mockRestore();
    expect(removed).toEqual(expect.arrayContaining(["mouseup", "dragend", "blur"]));
  });

  it("keeps a composition held through a mouseup, and lets blur end it", async () => {
    const editor = makeEditor([para(txt("ab "), raw(":mark[hi]"))]);
    editor.view.dispatch(editor.state.tr.setMeta(pmdViewKey, { ime: true }));
    editor.view.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    window.dispatchEvent(new MouseEvent("mouseup"));
    // The press itself lets go after its click.
    await new Promise((r) => setTimeout(r, 0));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(true);
    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(false);
  });

  it("is released by a drag's end as well as by mouseup", () => {
    const editor = makeEditor([para(txt("ab "), raw(":mark[hi]"))]);
    editor.view.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(true);
    window.dispatchEvent(new Event("dragend"));
    expect(pmdViewKey.getState(editor.state)?.held).toBe(false);
  });
});

describe("a construct that fills its line", () => {
  it("does the same when several constructs side by side fill the line", () => {
    const editor = makeEditor([para(txt("x")), para(raw(":check{name=a}:check{name=b}"))]);
    const line = editor.view.dom.querySelectorAll("p")[1];
    expect(line.querySelectorAll(".pmd-field")).toHaveLength(2);
    expect(line.querySelector(".pmd-anchor")?.textContent).toBe("}");
  });

  it("leaves its last character in the line, unseen, as a caret target", () => {
    const editor = makeEditor([para(txt("x")), para(raw(":field{name=a}"))]);
    const dom = editor.view.dom;
    expect(dom.querySelector(".pmd-field")).not.toBeNull();
    expect(dom.querySelector(".pmd-anchor")?.textContent).toBe("}");
    expect(dom.querySelectorAll("p")[1].querySelector(".pmd-hide")?.textContent).toBe(
      ":field{name=a",
    );
  });
});

describe("a construct that ends its line after other text", () => {
  it.each([
    [":field{name=a}", "}"],
    [":mark[hi]", "]"],
    [":span[hi]{.big}", "}"],
  ])("leaves the last character of %s there, so the End key goes past it", (source, last) => {
    const editor = makeEditor([para(txt("x")), para(txt("Name: "), raw(source))]);
    expect(editor.view.dom.querySelector(".pmd-anchor")?.textContent).toBe(last);
  });

  it("does so before a line break within the paragraph", () => {
    const line = [txt("Name: "), raw(":field{name=a}"), { type: "hardBreak" }, txt("next")];
    const editor = makeEditor([para(txt("x")), para(...line)]);
    expect(editor.view.dom.querySelector(".pmd-anchor")?.textContent).toBe("}");
  });

  it("hides all of it where text follows", () => {
    const editor = makeEditor([para(txt("x")), para(raw(":field{name=a}"), txt(" here"))]);
    expect(editor.view.dom.querySelector(".pmd-anchor")).toBeNull();
  });
});

describe("the document is never written", () => {
  it("leaves the text and the save path's input alone", () => {
    const editor = makeEditor(DOC);
    const before = JSON.stringify(editor.getJSON());
    setData(editor, {
      breaks: readBreakRules("#why { break-before: page }"),
      form: { "full-name": "Ada" },
    });
    editor.commands.setTextSelection(3);
    expect(JSON.stringify(editor.getJSON())).toBe(before);
  });

  it("draws nothing for a document that is not .pmd", () => {
    const editor = makeEditor(DOC, "md");
    setData(editor, {
      breaks: readBreakRules("#why { break-before: page }"),
      form: { "full-name": "Ada" },
    });
    expect(editor.view.dom.querySelector(".pmd-sheet-gap, .pmd-field, [data-pmd-id]")).toBeNull();
  });
});

describe("Enter in a raw line", () => {
  it("at the start, adds an ordinary empty paragraph above the raw line", () => {
    const editor = makeEditor([marker("::: note"), para(txt("x")), marker(":::")]);
    editor.commands.setTextSelection(1);
    editor.commands.splitBlock();
    expect(editor.state.doc.child(0).attrs.markdownHtml).toBeNull();
    expect(editor.state.doc.child(0).textContent).toBe("");
    expect(editor.state.doc.child(1).attrs.markdownHtml).toBe(true);
    expect(editor.state.doc.child(1).textContent).toBe("::: note");
  });

  it("in the middle, keeps both halves raw: both are existing source", () => {
    const editor = makeEditor([marker("<div>\n<p>hi</p>"), para(txt("x"))]);
    editor.commands.setTextSelection(1 + 5);
    editor.commands.splitBlock();
    expect(editor.state.doc.child(0).attrs.markdownHtml).toBe(true);
    expect(editor.state.doc.child(1).attrs.markdownHtml).toBe(true);
    expect(editor.state.doc.child(1).textContent).toBe("\n<p>hi</p>");
  });

  it("in a list item, at the start, makes the new item's paragraph ordinary", () => {
    const editor = makeEditor([
      { type: "bulletList", content: [{ type: "listItem", content: [marker("<span>a</span>")] }] },
    ]);
    // doc > bulletList > listItem > paragraph: the text starts at 3.
    editor.commands.setTextSelection(3);
    editor.commands.splitListItem("listItem");
    const list = editor.state.doc.child(0);
    expect(list.childCount).toBe(2);
    expect(list.child(0).child(0).attrs.markdownHtml).toBeNull();
    expect(list.child(1).child(0).attrs.markdownHtml).toBe(true);
  });

  it("at the end, starts an ordinary paragraph", () => {
    const editor = makeEditor([marker("::: note"), para(txt("x")), marker(":::")]);
    editor.commands.setTextSelection(1 + "::: note".length);
    editor.commands.splitBlock();
    expect(editor.state.doc.child(0).attrs.markdownHtml).toBe(true);
    expect(editor.state.doc.child(1).attrs.markdownHtml).toBeNull();
  });
});

describe("images (PR C)", () => {
  const url = { state: "url" as const, url: "blob:test/1", w: 40, h: 20 };
  function setImages(
    editor: Editor,
    map: Record<string, ImageState>,
    broken: ImageLookup["broken"] = () => {},
  ) {
    const images: ImageLookup = { get: (id) => map[id], broken };
    editor.view.dispatch(editor.state.tr.setMeta(pmdViewKey, { images }));
  }

  it("draws a checked asset as an image at its size, twice when used twice", () => {
    const editor = makeEditor([
      para(txt("See "), raw("![Logo](asset:logo)"), txt(" and "), raw("![Logo again](asset:logo)")),
    ]);
    expect(editor.view.dom.querySelector("img")).toBeNull();
    expect(editor.view.dom.querySelectorAll(".pmd-image")).toHaveLength(2);
    setImages(editor, { logo: url });
    const imgs = [...editor.view.dom.querySelectorAll<HTMLImageElement>("img.pmd-image-img")];
    expect(imgs.map((i) => [i.getAttribute("src"), i.alt, i.width, i.height])).toEqual([
      ["blob:test/1", "Logo", 40, 20],
      ["blob:test/1", "Logo again", 40, 20],
    ]);
    expect(editor.view.dom.querySelector(".pmd-image")).toBeNull();
  });

  it("labels an image with no description 'Image', and keeps later uses' elements when an earlier one is revealed", () => {
    const editor = makeEditor([
      para(txt("See "), raw("![](asset:logo)"), txt(" and "), raw("![Again](asset:logo)")),
    ]);
    setImages(editor, { logo: url });
    const [first, second] = editor.view.dom.querySelectorAll<HTMLImageElement>("img");
    expect(first.alt).toBe("Image");
    editor.commands.setTextSelection(6);
    const after = editor.view.dom.querySelectorAll<HTMLImageElement>("img");
    expect(after).toHaveLength(1);
    expect(after[0]).toBe(second);
  });

  it("shows the alternative text while loading, on failure, and for an image that is not an asset", () => {
    const editor = makeEditor([
      para(
        txt("See "),
        raw("![Wait](asset:a)"),
        txt(" "),
        raw("![Broken](asset:b)"),
        txt(" "),
        raw("![Web](https://x.test/p.png)"),
      ),
    ]);
    setImages(editor, { a: { state: "pending" }, b: { state: "failed" } });
    const tokens = [...editor.view.dom.querySelectorAll(".pmd-image")];
    expect(tokens.map((t) => [t.textContent, t.classList.contains("pmd-image-pending")])).toEqual([
      ["Wait", true],
      ["Broken", false],
      ["Web", false],
    ]);
    expect(editor.view.dom.querySelector("img")).toBeNull();
  });

  it("puts the caret at the image's source when the image is pressed", () => {
    const editor = makeEditor([para(txt("x "), raw("![Logo](asset:logo)"))]);
    setImages(editor, { logo: url });
    const img = editor.view.dom.querySelector("img") as HTMLImageElement;
    img.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(editor.state.selection.from).toBe(3);
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(editor.view.dom.querySelector("img")).toBeNull();
  });

  it("leaves a shift-press on an image to ProseMirror, which extends the selection", () => {
    const editor = makeEditor([para(txt("x "), raw("![Logo](asset:logo)"))]);
    setImages(editor, { logo: url });
    const img = editor.view.dom.querySelector("img") as HTMLImageElement;
    const ev = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      shiftKey: true,
    });
    img.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });

  it("shows the description in place of an image the browser can't decode, without editing the text", async () => {
    const editor = makeEditor([para(txt("x "), raw("![Logo](asset:logo)"))]);
    const broken = vi.fn();
    setImages(editor, { logo: url }, broken);
    const before = editor.state.doc.toJSON();
    const img = editor.view.dom.querySelector("img") as HTMLImageElement;
    img.dispatchEvent(new Event("error"));
    expect(broken).toHaveBeenCalledWith("logo", "blob:test/1");
    // Let ProseMirror's DOM observer see the swap: it must not read it as typing.
    await new Promise((r) => setTimeout(r, 30));
    editor.view.dispatch(editor.state.tr.setMeta("noop", true));
    expect(editor.state.doc.toJSON()).toEqual(before);
    expect(editor.view.dom.querySelector("img")).toBeNull();
    expect(editor.view.dom.querySelector(".pmd-image")?.textContent).toBe("Logo");
  });

  it("shows the source, not the image, under the caret", () => {
    const editor = makeEditor([para(txt("x "), raw("![Logo](asset:logo)"))]);
    setImages(editor, { logo: url });
    expect(editor.view.dom.querySelector("img")).not.toBeNull();
    editor.commands.setTextSelection(5);
    expect(editor.view.dom.querySelector("img")).toBeNull();
    expect(editor.view.dom.querySelector(".pmd-source")?.textContent).toBe("![Logo](asset:logo)");
  });
});
