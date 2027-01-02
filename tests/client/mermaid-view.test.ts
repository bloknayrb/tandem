import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import type { DiagramResult, DrawRequest } from "../../src/client/editor/diagram/draw-diagram";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import {
  MermaidViewExtension,
  mermaidItems,
} from "../../src/client/editor/extensions/mermaid-view";
import { PmdViewExtension } from "../../src/client/editor/extensions/pmd-view";
import { SLASH_COMMANDS } from "../../src/client/editor/slash-menu/commands";

/**
 * What stands in the page for each diagram, and when. Mermaid itself is
 * `draw-diagram.test.ts`'s, the queue `diagrams.test.ts`'s, and where things stand
 * on screen `tests/e2e/mermaid.spec.ts`'s.
 */

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const para = (t: string): JSONContent => ({
  type: "paragraph",
  ...(t ? { content: [{ type: "text", text: t }] } : {}),
});
const diagram = (source: string, language = "mermaid"): JSONContent => ({
  type: "codeBlock",
  attrs: { language },
  ...(source ? { content: [{ type: "text", text: source }] } : {}),
});

/** Drawings that come when the test says so. */
class FakeDiagrams {
  done = new Map<string, DiagramResult>();
  wants: readonly DrawRequest[] = [];
  onDrawn = () => {};
  closed = false;
  down = false;
  open = (onDrawn: () => void) => {
    this.onDrawn = onDrawn;
    return {
      known: (r: DrawRequest) => this.done.get(r.source),
      want: (wants: readonly DrawRequest[]) => void (this.wants = wants),
      down: () => this.down,
      close: () => void (this.closed = true),
    };
  };
  async arrive(...results: [string, string | { error: string }][]) {
    for (const [source, r] of results)
      this.done.set(source, typeof r === "string" ? { src: r, width: 10.2, height: 20 } : r);
    this.onDrawn();
    await frame();
  }
}
const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

async function open(content: JSONContent[], format = "md") {
  const diagrams = new FakeDiagrams();
  const element = document.createElement("div");
  document.body.appendChild(element);
  const getFormat = () => format;
  const editor = new Editor({
    element,
    content: { type: "doc", content },
    extensions: [
      ...buildSchemaExtensions(),
      PmdViewExtension.configure({ getFormat }),
      MermaidViewExtension.configure({ getFormat, diagrams }),
    ],
  });
  editors.push(editor);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  await frame();
  const srcs = (id: string) =>
    [...editor.view.dom.querySelectorAll(`[data-testid="${id}"] img`)].map((i) =>
      i.getAttribute("src"),
    );
  const at = (i: number) => mermaidItems(editor.state.doc)[i].from + 1;
  return {
    editor,
    diagrams,
    at,
    drawn: () => srcs("mermaid-drawn"),
    preview: () => srcs("mermaid-preview"),
    $: (sel: string) => [...editor.view.dom.querySelectorAll<HTMLElement>(sel)],
  };
}

describe("mermaidItems", () => {
  it("finds mermaid blocks wherever they stand, and no others", async () => {
    const { editor } = await open([
      diagram("a"),
      diagram("b", "js"),
      { type: "blockquote", content: [diagram("c", "Mermaid")] },
      para("end"),
    ]);
    expect(mermaidItems(editor.state.doc).map((i) => i.source)).toEqual(["a", "c"]);
  });
});

describe("the drawings", () => {
  it("stand in for the source once they are there, and not before", async () => {
    const { diagrams, drawn, $ } = await open([diagram("a\nb"), para("end")]);
    expect(diagrams.wants.map((w) => w.source)).toEqual(["a\nb"]);
    expect($(".drawn-block, .drawn-hide, .drawn-error")).toHaveLength(0);
    await diagrams.arrive(["a\nb", "A"]);
    expect(drawn()).toEqual(["A"]);
    expect($(".drawn-hide-lines")[0].textContent).toBe("a\nb");
    expect(diagrams.wants).toEqual([]);
    const img = $("img.diagram-picture")[0] as HTMLImageElement;
    expect([img.width, img.height, img.alt]).toEqual([11, 20, "Diagram"]);
  });

  it("are asked for in no other kind of document", async () => {
    const { diagrams, $ } = await open([diagram("a"), para("end")], "pmd");
    await diagrams.arrive(["a", "A"]);
    expect(diagrams.wants).toEqual([]);
    expect($("img")).toHaveLength(0);
  });

  it("are named for the diagram's title", async () => {
    const source = "---\ntitle: How it goes\n---\ngraph TD";
    const { diagrams, $ } = await open([diagram(source), para("end")]);
    await diagrams.arrive([source, "A"]);
    expect($("img")[0].getAttribute("alt")).toBe("Diagram: How it goes");
  });

  it("are not named for a word that only begins like a title", async () => {
    for (const source of ["graph TD\n titleBox --> B", "graph TD\n title --> B"]) {
      const { diagrams, $ } = await open([diagram(source), para("end")]);
      await diagrams.arrive([source, "A"]);
      expect($("img")[0].getAttribute("alt")).toBe("Diagram");
    }
  });

  it("go under the source while the caret is in it", async () => {
    const { editor, diagrams, at, drawn, preview } = await open([diagram("a"), para("end")]);
    await diagrams.arrive(["a", "A"]);
    editor.commands.setTextSelection(at(0));
    expect([drawn(), preview()]).toEqual([[], ["A"]]);
  });

  it("keep the last one until the next is there, and behind what is wrong", async () => {
    const { editor, diagrams, at, drawn, preview, $ } = await open([diagram("ab"), para("end")]);
    await diagrams.arrive(["ab", "A"]);
    editor.view.dispatch(editor.state.tr.insertText("x", at(0)));
    expect(drawn()).toEqual(["A"]);
    editor.commands.setTextSelection(at(0));
    expect(preview()).toEqual(["A"]);
    await diagrams.arrive(["axb", { error: "Line 1: no" }]);
    expect(preview()).toEqual(["A"]);
    expect($(".drawn-stale .drawn-problem")[0].textContent).toBe("Line 1: no");
    // Left like that, the source stays, with what is wrong under it.
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect([drawn(), preview()]).toEqual([[], []]);
    expect($("pre.drawn-error")).toHaveLength(1);
    expect($(".drawn-problem")[0].textContent).toBe("Line 1: no");
  });

  it("are not shown for a new one that stands where another was", async () => {
    const { editor, diagrams, drawn } = await open([diagram("a"), diagram("b"), para("end")]);
    await diagrams.arrive(["a", "A"], ["b", "B"]);
    const doc = { type: "doc", content: [diagram("b"), diagram("c"), para("end")] };
    const { tr, schema } = editor.state;
    editor.view.dispatch(tr.replaceWith(0, tr.doc.content.size, schema.nodeFromJSON(doc).content));
    await diagrams.arrive();
    expect(drawn()).toEqual(["B"]);
  });

  it("don't cover a changed source when no more can be drawn", async () => {
    const { editor, diagrams, at, drawn } = await open([diagram("ab"), diagram("c"), para("end")]);
    await diagrams.arrive(["ab", "A"], ["c", "C"]);
    editor.view.dispatch(editor.state.tr.insertText("x", at(0)));
    diagrams.down = true;
    await diagrams.arrive();
    expect(drawn()).toEqual(["C"]);
  });

  it("stay with their own block when another comes or goes", async () => {
    const { editor, diagrams, drawn } = await open([diagram("a"), diagram("b"), para("end")]);
    await diagrams.arrive(["a", "A"], ["b", "B"]);
    editor.commands.insertContentAt(0, diagram("new"), { updateSelection: false });
    expect(drawn()).toEqual(["A", "B"]);
    await diagrams.arrive(["new", "N"]);
    expect(drawn()).toEqual(["N", "A", "B"]);
  });

  it("wait while the mouse button is down", async () => {
    const { editor, diagrams, drawn } = await open([diagram("a"), para("end")]);
    editor.view.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    await diagrams.arrive(["a", "A"]);
    expect(drawn()).toEqual([]);
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    await frame();
    await frame();
    expect(drawn()).toEqual(["A"]);
  });

  it("mark an empty block, and let go of the drawings with the editor", async () => {
    const { editor, diagrams, $ } = await open([diagram(""), para("end")]);
    expect($("pre.mermaid-empty")).toHaveLength(1);
    expect(diagrams.wants).toEqual([]);
    editor.destroy();
    expect(diagrams.closed).toBe(true);
  });
});

describe("the slash menu's row", () => {
  const row = SLASH_COMMANDS.find((c) => c.id === "diagram");
  const types = (editor: Editor) => (editor.getJSON().content ?? []).map((n) => n.type);

  it("is there in Markdown only", () => {
    expect([row?.inFormat?.("md"), row?.inFormat?.("pmd"), row?.inFormat?.("txt")]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("takes an empty line's place, and goes below one with words", async () => {
    const { editor } = await open([para(""), para("words")]);
    editor.commands.setTextSelection(1);
    row?.run(editor);
    expect(types(editor)).toEqual(["codeBlock", "paragraph"]);
    expect(editor.state.selection.$from.parentOffset).toBe(
      mermaidItems(editor.state.doc)[0].source.length,
    );
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    row?.run(editor);
    expect(types(editor).slice(0, 3)).toEqual(["codeBlock", "paragraph", "codeBlock"]);
    expect(editor.state.doc.child(1).textContent).toBe("words");
  });

  it("takes an empty list item's line too", async () => {
    const item = { type: "listItem", content: [para("")] };
    const { editor } = await open([{ type: "bulletList", content: [item] }, para("end")]);
    editor.commands.setTextSelection(3);
    row?.run(editor);
    const inItem = editor.state.doc.child(0).child(0);
    expect([inItem.childCount, inItem.child(0).type.name]).toEqual([1, "codeBlock"]);
    const { $from } = editor.state.selection;
    expect([$from.parent.type.name, $from.parentOffset]).toEqual([
      "codeBlock",
      mermaidItems(editor.state.doc)[0].source.length,
    ]);
  });
});
