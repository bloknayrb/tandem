import { Editor } from "@tiptap/core";
import { type EditorState, TextSelection } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { prefixOf } from "../../../src/client/editor/pmd-page-edit/block-ids";
import {
  PE_BREAK,
  PE_FREE,
  PE_MARK,
} from "../../../src/client/editor/pmd-page-edit/decoration-specs";
import { flowSets } from "../../../src/client/editor/pmd-page-edit/flow-sets";
import {
  disturbersOf,
  modelRuns,
  modelsFor,
  PE_FLOW,
  pairedBlocks,
  topBlocks,
} from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import { DRAWN, NOT_DRAWN, PAIRED } from "../../../src/client/editor/pmd-page-edit/mode-css";
import {
  LOADING_NOTE,
  MODE_CSS,
  type PageEditApply,
  type PageEditMeta,
  PE_ON,
  pmdPageEditKey,
  pmdPageEditPlugin,
} from "../../../src/client/editor/pmd-page-edit/plugin";
import type { Underlay } from "../../../src/client/editor/pmd-page-edit/underlay";
import { type PmNodeLike, type RunBlock, textOfNode } from "../../../src/client/utils/pmd-runs";

/**
 * What each top-level block of the editor is drawn as, read the way the base
 * sheet's rules read it: a paired block is one carrying no other marker.
 */
function drawnAs(e: Editor): string[] {
  return [...e.view.dom.children]
    .filter((c) => !c.classList.contains("ProseMirror-widget"))
    .map((c) => {
      if (c.classList.contains(PE_FREE)) return "free";
      if (c.classList.contains(PE_FLOW)) return "flow";
      return c.querySelector(`.${PE_BREAK}`) ? "paired" : "collapsed";
    });
}

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

function setup(html: string) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, content: html, extensions: buildSchemaExtensions() });
  editors.push(e);
  const onFail = vi.fn();
  e.registerPlugin(pmdPageEditPlugin({ zoom: () => null, onFail }), (p, ps) => [p, ...ps]);
  return { e, onFail };
}

function answer(e: Editor, i: number): RunBlock {
  const t = textOfNode(topBlocks(e.state.doc)[i].node as unknown as PmNodeLike)!;
  const words: [number, number, number, number][] = [];
  for (const m of t.text.matchAll(/\S+/g))
    words.push([m.index, m[0].length, words.length * 50_000, 0]);
  return {
    ordinal: i,
    digest: t.digest,
    copies: 1,
    copy: 0,
    align: null,
    runs: [
      {
        page: 0,
        baseline: 20_000 * (i + 1),
        face: 0,
        size: 11_000,
        colour: "000000",
        features: [],
        lang: null,
        right: null,
        words,
      },
    ],
  };
}

function apply(e: Editor, extra: Partial<PageEditApply> = {}) {
  const blocks = [answer(e, 0), answer(e, 1)];
  const meta: PageEditMeta = {
    apply: {
      applied: { key: "k", blocks, models: modelsFor(e.state.doc, blocks) },
      families: new Map([
        [0, [`pmd-${"a".repeat(59)}`]],
        [1, [`pmd-${"a".repeat(59)}`]],
      ]),
      underlay: null,
      blockPages: null,
      leafPaths: null,
      ...extra,
    },
  };
  e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, meta));
}

describe("pmdPageEditPlugin", () => {
  it("is inert until a layout is applied", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    expect(e.view.dom.classList.contains(PE_ON)).toBe(false);
    expect(e.view.dom.querySelector(`.${PE_FREE}, .${PE_FLOW}, .${PE_BREAK}`)).toBeNull();
  });

  it("decorates paired blocks once applied, and clears", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    expect(e.view.dom.classList.contains(PE_ON)).toBe(true);
    expect(drawnAs(e)).toEqual(["paired", "paired"]);
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, { clear: true }));
    expect(e.view.dom.classList.contains(PE_ON)).toBe(false);
    expect(e.view.dom.querySelector(`.${PE_FREE}, .${PE_FLOW}, .${PE_BREAK}`)).toBeNull();
    expect(e.view.dom.querySelector(".pmd-pe-run")).toBeNull();
  });

  it("collapses every kind of unpaired block, so none takes the paired default", () => {
    const { e } = setup(
      "<p>one two</p><p>three four</p><p>hidden</p><h2>hidden head</h2><pre><code>x = 1</code></pre>" +
        "<hr><table><tbody><tr><td>cell</td></tr></tbody></table><p></p>",
    );
    apply(e);
    // The empty paragraph flows (free): the caret can go there.
    expect(drawnAs(e)).toEqual([
      "paired",
      "paired",
      "collapsed",
      "collapsed",
      "collapsed",
      "collapsed",
      "collapsed",
      "free",
    ]);
    // A collapsed block carries no decoration of its own.
    for (const k of [...e.view.dom.children].slice(2, 7))
      expect(k.className).not.toMatch(/pmd-pe-/);
  });

  it("reaches each kind of block with the right resets", () => {
    const root = document.createElement("div");
    root.className = PE_ON;
    const block = (cls: string, child?: string) => {
      const p = document.createElement("p");
      if (cls) p.className = cls;
      if (child) {
        const w = document.createElement("span");
        w.className = child;
        p.append(w);
      }
      p.append("text");
      root.append(p);
      return p;
    };
    const kinds = {
      paired: block("", PE_BREAK),
      flow: block(PE_FLOW),
      // A flowing block keeps line 0's spacer (faults 1 and 2): drawn, never paired.
      flowSpaced: block(PE_FLOW, PE_BREAK),
      free: block(PE_FREE),
      collapsed: block(""),
      widget: block("ProseMirror-widget"),
    };
    // A table's spacers would sit deeper than its top element: still paired.
    const wrapped = document.createElement("div");
    wrapped.append(block("", PE_BREAK));
    root.append(wrapped);
    const reach = (sel: string) =>
      Object.entries({ ...kinds, wrapped })
        .filter(([, el]) => el.matches(`.${PE_ON} > ${sel}`))
        .map(([k]) => k);
    expect(reach(DRAWN)).toEqual(["paired", "flow", "flowSpaced", "wrapped"]);
    expect(reach(PAIRED)).toEqual(["paired", "wrapped"]);
    // A free block has resets of its own, with no left margin forced (R22).
    expect(reach(NOT_DRAWN)).toEqual(["collapsed", "widget"]);
  });

  it("an edited block flows the browser's way; the other stays paired", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    e.commands.insertContentAt(topBlocks(e.state.doc)[1].pos + 3, "x");
    expect(drawnAs(e)).toEqual(["paired", "flow"]);
  });

  it("lets no input rule fire while applied: typed text goes in as typed", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    const typeAt = (pos: number, text: string) =>
      e.view.someProp("handleTextInput", (f) => f(e.view, pos, pos, text, () => e.state.tr));
    // Before the layout, "# " at a paragraph's start makes a heading.
    const start = topBlocks(e.state.doc)[1].pos + 1;
    e.commands.insertContentAt(start, "#");
    typeAt(start + 1, " ");
    expect(e.state.doc.child(1).type.name).toBe("heading");
    const { e: f } = setup("<p>one two</p><p>three four</p>");
    apply(f);
    const s2 = topBlocks(f.state.doc)[1].pos + 1;
    f.view.dispatch(f.state.tr.insertText("#", s2));
    const handled = f.view.someProp("handleTextInput", (g) =>
      g(f.view, s2 + 1, s2 + 1, " ", () => f.state.tr),
    );
    expect(handled).toBe(true);
    expect(f.state.doc.child(1).type.name).toBe("paragraph");
    expect(f.state.doc.child(1).textContent).toBe("# three four");
  });

  it("puts the caret after typed text, even when the state's selection was elsewhere", () => {
    // Edge 6b: ArrowLeft moved the DOM caret, its selectionchange was not read
    // yet, and the state's caret one character on was mapped past the typed text.
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const start = topBlocks(e.state.doc)[1].pos + 1;
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, start + 1))); // selection-ok: test
    e.view.someProp("handleTextInput", (f) => f(e.view, start, start, "Q", () => e.state.tr));
    expect(e.state.doc.child(1).textContent).toBe("Qthree four");
    expect(e.state.selection.head).toBe(start + 1);
    // A replacement (a spelling fix of "hr" in "Qthree") keeps the mapped caret.
    const end = start + "Qthree four".length;
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, end))); // selection-ok: test
    e.view.someProp("handleTextInput", (f) =>
      f(e.view, start + 2, start + 4, "rh", () => e.state.tr),
    );
    expect(e.state.doc.child(1).textContent).toBe("Qtrhee four");
    expect(e.state.selection.head).toBe(end);
  });

  it("aims a click over a line's spacer at that line, even when it targets the block before (WebKit)", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const [first, second] = topBlocks(e.state.doc);
    const above = e.view.nodeDOM(first.pos) as HTMLElement;
    const block = e.view.nodeDOM(second.pos) as HTMLElement;
    const rect = (top: number, bottom: number) => () => new DOMRect(0, top, 100, bottom - top);
    above.getBoundingClientRect = rect(0, 40);
    block.getBoundingClientRect = rect(40, 80);
    for (const m of block.querySelectorAll<HTMLElement>(`.${PE_MARK}`)) {
      m.getBoundingClientRect = rect(60, 60);
    }
    const asked: number[] = [];
    e.view.posAtCoords = ({ top }) => {
      asked.push(top);
      return { pos: second.pos + 1, inside: -1 };
    };
    const down = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      detail: 1,
      clientX: 10,
      clientY: 45,
    });
    above.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(asked).toEqual([59]);
    expect(e.state.selection.head).toBe(second.pos + 1);
  });

  it("leaves a click on a line's own box to the browser", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const block = e.view.nodeDOM(topBlocks(e.state.doc)[1].pos) as HTMLElement;
    block.getBoundingClientRect = () => new DOMRect(0, 40, 100, 40);
    for (const m of block.querySelectorAll<HTMLElement>(`.${PE_MARK}`)) {
      m.getBoundingClientRect = () => new DOMRect(0, 60, 0, 0);
    }
    const down = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      detail: 1,
      clientY: 59.5,
    });
    block.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
  });

  it("maps, rather than rebuilds, the block being composed", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const before = pmdPageEditKey.getState(e.state)!.decos;
    const at = topBlocks(e.state.doc)[1].pos + 3;
    // selection-ok: the input method's caret, in the block it composes.
    const tr = e.state.tr.setSelection(TextSelection.create(e.state.doc, at));
    e.view.dispatch(tr.insertText("x").setMeta("composition", 1));
    const after = pmdPageEditKey.getState(e.state)!.decos;
    expect(after.find().length).toBe(before.find().length);
    expect(e.view.dom.querySelector(`.${PE_FLOW}`)).toBeNull();
  });

  it("marks a block a remote edit adds mid-composition, so it is not drawn as paired", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    // selection-ok: the input method's caret, in the first block.
    e.view.dispatch(
      e.state.tr.setSelection(TextSelection.create(e.state.doc, topBlocks(e.state.doc)[0].pos + 2)),
    );
    const end = e.state.doc.content.size;
    const added = e.state.tr.insert(
      end,
      e.state.schema.nodes.paragraph.create(null, e.state.schema.text("new")),
    );
    e.view.dispatch(added.setMeta("composition", 1));
    expect(pmdPageEditKey.getState(e.state)?.mapped).toBe(true);
    expect(drawnAs(e)).toEqual(["paired", "paired", "free"]);
  });

  it("never hides a composed block whose marks a replace across blocks dropped", () => {
    const { e } = setup("<p>one two</p><p>three four</p><p>five six</p>");
    apply(e);
    const first = topBlocks(e.state.doc)[0].pos;
    e.view.dispatch(e.state.tr.insertText("x", first + 2));
    expect(drawnAs(e)[0]).toBe("flow");
    // An input method replacing a selection from the first block into the second.
    const from = first + 3;
    const to = topBlocks(e.state.doc)[1].pos + 4;
    // selection-ok: the input method's selection, across two blocks.
    const tr = e.state.tr.setSelection(TextSelection.create(e.state.doc, from, to));
    e.view.dispatch(tr.insertText("ク").setMeta("composition", 1));
    expect(pmdPageEditKey.getState(e.state)?.mapped).toBe(true);
    expect(drawnAs(e)[0]).not.toBe("collapsed");
  });

  it("never hides a composed block a remote edit rewrote", () => {
    const { e } = setup("<p>one two</p><p>three four</p><p>five six</p>");
    apply(e);
    const first = topBlocks(e.state.doc)[0].pos;
    e.view.dispatch(e.state.tr.insertText("x", first + 2));
    // selection-ok: the input method's caret, in the first block.
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, first + 3)));
    const json = e.state.doc.toJSON();
    json.content[0].content[0].text += "y";
    const next = e.state.schema.nodeFromJSON(json);
    const tr = e.state.tr.replaceWith(0, e.state.doc.content.size, next.content);
    // selection-ok: the caret kept in the block being composed.
    tr.setSelection(TextSelection.create(tr.doc, first + 3));
    e.view.dispatch(tr.setMeta(ySyncPluginKey, {}).setMeta("composition", 1));
    expect(pmdPageEditKey.getState(e.state)?.mapped).toBe(true);
    expect(drawnAs(e)[0]).toBe("flow");
  });

  it("builds the decorations again once a composition ends", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const at = topBlocks(e.state.doc)[1].pos + 3;
    // selection-ok: the input method's caret, in the block it composes.
    const tr = e.state.tr.setSelection(TextSelection.create(e.state.doc, at));
    e.view.dispatch(tr.insertText("x").setMeta("composition", 1));
    expect(pmdPageEditKey.getState(e.state)?.mapped).toBe(true);
    e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, { rebuild: true } satisfies PageEditMeta));
    expect(pmdPageEditKey.getState(e.state)?.mapped).toBe(false);
    expect(e.view.dom.querySelector(`.${PE_FLOW}`)).not.toBeNull();
  });

  it("refuses a local edit inside a block it collapsed, never a sync one", () => {
    const { e } = setup("<p>one two</p><p>three four</p><p>hidden</p>");
    apply(e);
    const hidden = topBlocks(e.state.doc)[2].pos;
    const before = e.state.doc;
    e.view.dispatch(e.state.tr.insertText("x", hidden + 2));
    expect(e.state.doc.eq(before)).toBe(true);
    // Backspace's join from a word end, or any other path, is the same edit.
    e.view.dispatch(e.state.tr.join(hidden));
    expect(e.state.doc.eq(before)).toBe(true);
    e.view.dispatch(
      e.state.tr.insertText("x", hidden + 2).setMeta(ySyncPluginKey, { isChangeOrigin: true }),
    );
    expect(e.state.doc.child(2).textContent).toBe("hxidden");
  });

  it("refuses deleting a hidden block on a page still loading near the view, with a note", async () => {
    const element = document.createElement("div");
    document.body.appendChild(element);
    const e = new Editor({
      element,
      content: "<p>one two</p><p>three four</p><p>hidden</p>",
      extensions: buildSchemaExtensions(),
    });
    editors.push(e);
    const onNote = vi.fn();
    e.registerPlugin(pmdPageEditPlugin({ zoom: () => null, onFail: vi.fn(), onNote }), (p, ps) => [
      p,
      ...ps,
    ]);
    let undrawn = new Set([1]);
    const images = { undrawnNear: () => undrawn, destroy: () => {}, listen: () => {} };
    apply(e, {
      underlay: { width: 1, height: 1, gap: 0, images } as unknown as Underlay,
      blockPages: new Map([
        [0, [0]],
        [1, [0]],
        [2, [1]],
      ]),
    });
    const hidden = topBlocks(e.state.doc)[2];
    const before = e.state.doc;
    e.view.dispatch(e.state.tr.delete(hidden.pos, hidden.pos + hidden.node.nodeSize));
    expect(e.state.doc.eq(before)).toBe(true);
    expect(onNote).toHaveBeenCalledWith(LOADING_NOTE);
    // Judged by the set as it stands at each transaction: drawn now, deletable.
    undrawn = new Set();
    e.view.dispatch(e.state.tr.delete(hidden.pos, hidden.pos + hidden.node.nodeSize));
    expect(e.state.doc.childCount).toBe(2);
  });

  it("Enter at a flowing block's start leaves it flowing on its own text, not the new empty block", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const second = topBlocks(e.state.doc)[1].pos;
    e.commands.insertContentAt(second + 3, "x");
    e.view.dispatch(e.state.tr.split(second + 1));
    const st = pmdPageEditKey.getState(e.state)!;
    const at = st.flowing.get(pre(e, 1));
    expect(at).not.toBeNull();
    expect(e.state.doc.nodeAt(at as number)?.textContent).toBe("thxree four");
  });

  it("redraws after a refusal, so a change the browser made does not stay on screen", async () => {
    const { e } = setup("<p>one two</p><p>three four</p><p>hidden</p>");
    apply(e);
    const redrawn = vi.spyOn(e.view, "updateState");
    e.view.dispatch(e.state.tr.insertText("x", topBlocks(e.state.doc)[2].pos + 2));
    await Promise.resolve();
    expect(redrawn).toHaveBeenCalledWith(e.state);
  });

  it("refuses an input rule's transaction, and Enter goes in without one", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const rules = e.state.plugins.find((p) => (p.spec as { isInputRules?: boolean }).isInputRules);
    expect(rules).toBeDefined();
    const before = e.state.doc;
    e.view.dispatch(e.state.tr.insertText("x", 2).setMeta("inputRule", true));
    expect(e.state.doc.eq(before)).toBe(true);
    // "```" then Enter: a new paragraph, not a code block.
    const end = topBlocks(e.state.doc)[1].pos + 1 + "three four".length;
    e.view.dispatch(e.state.tr.insertText("```", end));
    e.view.dispatch(
      e.state.tr.setSelection(TextSelection.create(e.state.doc, end + 3)), // selection-ok: test
    );
    const handled = e.view.someProp("handleKeyDown", (f) =>
      f(e.view, new KeyboardEvent("keydown", { key: "Enter" })),
    );
    expect(handled).toBe(true);
    expect(e.state.doc.childCount).toBe(3);
    expect(e.state.doc.child(1).type.name).toBe("paragraph");
    expect(e.state.doc.child(2).type.name).toBe("paragraph");
  });

  it("lets an empty paragraph flow, and moves a caret out of a block the layout collapsed", () => {
    const { e } = setup("<p>one two</p><p>three four</p><p></p><ul><li><p>x</p></li></ul>");
    // The list's item paragraph is the leaf (lists-and-quotes plan L2b).
    const list = topBlocks(e.state.doc)[3].pos;
    e.view.dispatch(
      e.state.tr.setSelection(TextSelection.create(e.state.doc, list + 1)), // selection-ok: test
    );
    apply(e);
    const st = pmdPageEditKey.getState(e.state)!;
    expect(st.collapsed).toEqual([list]);
    // The applied layout moved the caret out of the list it collapsed.
    expect(e.state.selection.head).toBeLessThan(list);
    // Typing into the empty paragraph goes in.
    const empty = topBlocks(e.state.doc)[2].pos;
    e.view.dispatch(e.state.tr.insertText("z", empty + 1));
    expect(e.state.doc.child(2).textContent).toBe("z");
  });

  it("names the blocks in browser flow with the page they sit on", () => {
    const { e } = setup("<p>one two</p><p>three four</p><p></p>");
    apply(e);
    const st = pmdPageEditKey.getState(e.state)!;
    const paired = pairedBlocks(e.state.doc, st.layout!.applied);
    expect(disturbersOf(e.state.doc, paired, st.collapsed)).toEqual([
      { at: topBlocks(e.state.doc)[2].pos, page: 0 },
    ]);
  });

  it("keeps what it hid and what flows through a y-sync whole-document replace", () => {
    const { e } = setup("<p>one two</p><p>three four</p><ul><li><p>x</p></li></ul><p>tail</p>");
    apply(e);
    const before = pmdPageEditKey.getState(e.state)!;
    // A remote edit of the last paragraph, as y-sync sends it: one replace of everything.
    const doc = e.state.doc;
    const last = doc.child(3);
    const next = doc.copy(
      doc.content.replaceChild(3, last.type.create(last.attrs, e.schema.text("tail changed"))),
    );
    e.view.dispatch(
      e.state.tr.replaceWith(0, doc.content.size, next.content).setMeta(ySyncPluginKey, {}),
    );
    const st = pmdPageEditKey.getState(e.state)!;
    expect(st.collapsed).toEqual(before.collapsed);
    expect([...st.flowing.values()]).toEqual([...before.flowing.values()]);
  });

  it("keeps a run on its own letters while its unpaired block is typed in", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const pos = topBlocks(e.state.doc)[0].pos;
    const run = modelRuns(
      pmdPageEditKey.getState(e.state)!.layout!.applied.models.get(0)!,
      pre(e, 0),
      pos,
    )[0];
    e.view.dispatch(e.state.tr.insertText("zz", pos + 3));
    e.view.dispatch(e.state.tr.insertText("y", pos + 2));
    const kept = pmdPageEditKey.getState(e.state)!.runs.get(pre(e, 0))!;
    expect(kept.map((r) => [r.from, r.to])).toEqual([[run.from, run.to + 3]]);
    // And the decoration drawn is that span.
    const decos = pmdPageEditKey
      .getState(e.state)!
      .decos.find(run.from, run.to + 3)
      .filter((d) => d.from === run.from && d.to === run.to + 3);
    expect(decos.length).toBe(1);
  });

  it("keeps the mode's resets to a named list of properties, none of rule 9's forbidden ones", () => {
    // MODE_CSS is the one sheet text not built by page-css.ts: the editor's own
    // margins, padding and widgets reset, plus the root's own stacking.
    const named = new Set([
      "padding",
      "margin",
      "margin-left",
      "margin-right",
      "margin-bottom",
      // Paired blocks: their first line is placed by its spacer (PR 4.5);
      // flowing ones: their lift, from the page sheet's variable (PR 3010).
      "margin-top",
      // The editor's empty-paragraph placeholder, a pseudo-element: none.
      "content",
      "max-width",
      "box-sizing",
      "position",
      "z-index",
      "background",
      "display",
      "box-shadow",
      "outline",
      "border",
      "letter-spacing",
      "word-spacing",
      "font",
      // Black ink and caret on the white page (plan 4.4 §3), whatever the theme.
      "color",
      "caret-color",
      // ...and forced colours must not turn that ink to the system text colour.
      "forced-color-adjust",
      // Paired blocks only: lines start where their margin puts them (a caption is centred).
      "text-align",
      "text-indent",
      // A soft line end among a gap's zero-width characters draws as a space.
      "white-space",
      // A list, item or quote adds no bullet, number, italic or strike of its
      // own: the page draws those (lists-and-quotes plan L2b).
      "list-style",
      "font-style",
      "text-decoration",
    ]);
    const bare = MODE_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    const found = [...bare.matchAll(/([a-z-]+)\s*:\s*[^;{}]+;/g)].map((m) => m[1]);
    expect(found.length).toBeGreaterThan(10);
    for (const p of found) expect(named.has(p), p).toBe(true);
    // position only on the root, as relative (the layer under it is placed from it).
    expect([...bare.matchAll(/position\s*:\s*([a-z]+)/g)].map((m) => m[1])).toEqual(["relative"]);
    // Only ever black: never a theme colour, which can be near-white.
    for (const [, v] of bare.matchAll(/(?:^|[\s;{])(?:caret-)?color\s*:\s*([^;]+);/g))
      expect(v.trim()).toBe("#000000");
    expect(bare).toMatch(/a\[href\]:not\(\[data-tandem-link-blocked\]\)/);
    // Generated content only ever taken away (the editor's placeholder, a
    // container's marker), never added.
    const contents = [...bare.matchAll(/(?:^|[\s;{])content\s*:\s*([^;]+);/g)];
    expect(contents.length).toBeGreaterThan(0);
    for (const [, v] of contents) expect(v.trim()).toBe("none !important");
    for (const bad of ["transform", "float", "translate"])
      expect(
        found.some((p) => p.includes(bad)),
        bad,
      ).toBe(false);
  });

  it("shows a section collapsed in the Text view while the mode is on", () => {
    expect(MODE_CSS).toContain(".tandem-heading-collapsed-hidden { display: revert !important; }");
  });

  it("follows a paired block that Enter at its start moved, so its runs stay its own", () => {
    const { e } = setup("<p>one two</p><p>three four</p>");
    apply(e);
    const b = topBlocks(e.state.doc)[1].pos;
    e.view.dispatch(e.state.tr.split(b + 1)); // Enter at the start of "three four"
    const moved = topBlocks(e.state.doc)[2].pos;
    expect(pmdPageEditKey.getState(e.state)!.flowing.get(pre(e, 1))).toBe(moved);
    e.view.dispatch(e.state.tr.insertText("x", moved + 3));
    const st = pmdPageEditKey.getState(e.state)!;
    expect(st.flowing.get(pre(e, 1))).toBe(moved);
    expect(st.runs.get(pre(e, 1))?.[0].from).toBe(moved + 1);
  });
});

/** The prefix of answer block `ordinal` in `e`'s applied layout. */
function pre(e: { state: EditorState }, ordinal: number): string {
  return prefixOf(pmdPageEditKey.getState(e.state)!.layout!.applied, ordinal) as string;
}

describe("flowSets", () => {
  // Review of PR 2927: a block measured before it unpaired is still flowing for
  // its colour (it waits for its next page's drawing, rule 4); only its fonts
  // come from its page's sheet rather than the flow sheet.
  it("colours every unpaired block as flowing, and leaves only unmeasured ones to the flow sheet", () => {
    const model = { runs: [{ cls: "r" }], lines: [], breaks: [] };
    const layout = {
      applied: {
        models: new Map([1, 2, 3].map((n) => [n, model])),
        blocks: [1, 2, 3].map((n) => ({ ordinal: n, digest: `d${n}` })),
      },
      families: new Map([1, 2, 3].map((n) => [n, ["F"]])),
    } as unknown as PageEditApply;
    const [p1, p2, p3] = [1, 2, 3].map((n) => prefixOf(layout.applied, n) as string);
    const flowing = new Map<string, number | null>([
      [p1, 0],
      [p2, 10],
      [p3, 20],
    ]);
    const sets = flowSets(layout, flowing, new Set([p3]), new Map([[p1, {}]]));
    expect([...sets.colour].sort()).toEqual([p1, p2].sort());
    expect(sets.unmeasured.map((f) => f.prefix)).toEqual([p2]);
  });
});
