// Windows fault 1 (2027-01-01): undo of Enter is a y-sync transaction that
// replaces the whole document. The joined block must keep flowing under its
// prefix, with its runs on the same letters as before the Enter.
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import { buildSchemaExtensions } from "../../../src/client/editor/editor-extensions";
import { modelsFor, topBlocks } from "../../../src/client/editor/pmd-page-edit/layout-decorations";
import {
  type PageEditMeta,
  pmdPageEditKey,
  pmdPageEditPlugin,
} from "../../../src/client/editor/pmd-page-edit/plugin";
import { type PmNodeLike, type RunBlock, textOfNode } from "../../../src/client/utils/pmd-runs";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

const line = (baseline: number, size: number, words: [number, number, number, number][]) => ({
  page: 0,
  baseline,
  face: 0,
  size,
  colour: "000000",
  features: [] as [string, number][],
  lang: null,
  right: null,
  words,
});

function setup(html: string) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, content: html, extensions: buildSchemaExtensions() });
  editors.push(e);
  e.registerPlugin(pmdPageEditPlugin({ zoom: () => null, onFail: () => {} }), (p, ps) => [
    p,
    ...ps,
  ]);
  const texts = topBlocks(e.state.doc).map((t) => textOfNode(t.node as unknown as PmNodeLike)!);
  const blocks: RunBlock[] = [
    {
      ordinal: 0,
      digest: texts[0].digest,
      copies: 1,
      copy: 0,
      align: null,
      runs: [line(20_000, 11_000, [[0, 3, 0, 0]])],
    },
    {
      // "alpha beta" in one run, " gamma delta" in a larger one.
      ordinal: 1,
      digest: texts[1].digest,
      copies: 1,
      copy: 0,
      align: null,
      runs: [
        line(40_000, 11_000, [
          [0, 5, 0, 0],
          [6, 4, 50_000, 0],
        ]),
        line(40_000, 14_000, [
          [11, 5, 100_000, 0],
          [17, 5, 150_000, 0],
        ]),
      ],
    },
    {
      ordinal: 2,
      digest: texts[2].digest,
      copies: 1,
      copy: 0,
      align: null,
      runs: [line(60_000, 11_000, [[0, 3, 0, 0]])],
    },
  ];
  const meta: PageEditMeta = {
    apply: {
      applied: { key: "k", blocks, models: modelsFor(e.state.doc, blocks) },
      families: new Map(
        [0, 1, 2].map((i) => [i, [`pmd-${"a".repeat(59)}`, `pmd-${"b".repeat(59)}`]]),
      ),
      underlay: null,
      blockPages: null,
      leafPaths: null,
    },
  };
  e.view.dispatch(e.state.tr.setMeta(pmdPageEditKey, meta));
  return e;
}

/** Each run's text, in document order, for `prefix`. */
function runTexts(e: Editor, prefix: string): string[] {
  const st = pmdPageEditKey.getState(e.state)!;
  return (st.runs.get(prefix) ?? []).map((r) => e.state.doc.textBetween(r.from, r.to));
}

describe("undo of Enter (a y-sync replace)", () => {
  it("keeps the joined block flowing under its prefix, its runs on the same letters", () => {
    const e = setup("<p>top</p><p>alpha beta gamma delta</p><p>end</p>");
    const start = topBlocks(e.state.doc)[1].pos;
    const prefix = [...pmdPageEditKey.getState(e.state)!.flowing].find(([, p]) => p === start)![0];
    // Typed in first, so the block flows (the undo then does not restore the laid-out text).
    e.view.dispatch(e.state.tr.insertText("q", start + 1 + "alpha beta gamma delta".length));
    const original = e.state.doc;
    const before = runTexts(e, prefix);
    expect(before).toEqual(["alpha beta ", "gamma deltaq"]);
    // Enter after "alpha beta", then "nqv" typed in the new block: plain steps.
    const at = start + 1 + "alpha beta".length;
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, at)).split(at));
    e.view.dispatch(e.state.tr.insertText("nqv", at + 2));
    // The undo: y-tiptap replaces the whole document with the one before.
    e.view.dispatch(
      e.state.tr
        .replaceWith(0, e.state.doc.content.size, original.content)
        .setMeta(ySyncPluginKey, {}),
    );
    expect(e.state.doc.eq(original)).toBe(true);
    const st = pmdPageEditKey.getState(e.state)!;
    expect(st.layout).not.toBeNull();
    expect(st.flowing.get(prefix)).toBe(start);
    expect(runTexts(e, prefix)).toEqual(before);
  });

  it("guard: keeps both blocks' runs where they were when one y-sync change edits two paragraphs", () => {
    const e = setup("<p>top</p><p>alpha beta gamma delta</p><p>end</p>");
    const st0 = pmdPageEditKey.getState(e.state)!;
    const [p1, p2] = [topBlocks(e.state.doc)[1].pos, topBlocks(e.state.doc)[2].pos];
    const prefixAt = (pos: number) => [...st0.flowing].find(([, p]) => p === pos)![0];
    const json = e.state.doc.toJSON();
    json.content[1].content[0].text = "alpha betaX gamma delta";
    json.content[2].content[0].text = "Yend";
    const next = e.schema.nodeFromJSON(json);
    e.view.dispatch(
      e.state.tr.replaceWith(0, e.state.doc.content.size, next.content).setMeta(ySyncPluginKey, {}),
    );
    // Both blocks keep all their runs, each inside its block: moved by its
    // start, not through the change's one range, which spans both and would
    // squeeze the first block's second run into the next block and drop it.
    // (Which letters they cover is the layout's to correct: not pinned here.)
    expect(runTexts(e, prefixAt(p1)).map((t) => t.length)).toEqual([11, 11]);
    expect(runTexts(e, prefixAt(p2)).map((t) => t.length)).toEqual([3]);
  });

  it("keeps a lone block's runs on their letters when one y-sync change edits it in place", () => {
    // PR 3025 review 3, finding 2: a remote "X" after "alpha beta".
    const e = setup("<p>top</p><p>alpha beta gamma delta</p><p>end</p>");
    const st0 = pmdPageEditKey.getState(e.state)!;
    const p1 = topBlocks(e.state.doc)[1].pos;
    const prefix = [...st0.flowing].find(([, p]) => p === p1)![0];
    const json = e.state.doc.toJSON();
    json.content[1].content[0].text = "alpha betaX gamma delta";
    const next = e.schema.nodeFromJSON(json);
    e.view.dispatch(
      e.state.tr.replaceWith(0, e.state.doc.content.size, next.content).setMeta(ySyncPluginKey, {}),
    );
    // The "X" joins the run it was typed at the end of; the run after it
    // keeps its own letters, the last one included.
    expect(runTexts(e, prefix)).toEqual(["alpha betaX ", "gamma delta"]);
  });

  it("moves a lone block's runs by its start when one y-sync change edits it in two places", () => {
    // PR 3025 review 5, finding 1: the two edits fold into one replaced range.
    const e = setup("<p>top</p><p>alpha beta gamma delta</p><p>end</p>");
    const st0 = pmdPageEditKey.getState(e.state)!;
    const p1 = topBlocks(e.state.doc)[1].pos;
    const prefix = [...st0.flowing].find(([, p]) => p === p1)![0];
    const json = e.state.doc.toJSON();
    json.content[1].content[0].text = "Alpha beta gamma Delta";
    const next = e.schema.nodeFromJSON(json);
    e.view.dispatch(
      e.state.tr.replaceWith(0, e.state.doc.content.size, next.content).setMeta(ySyncPluginKey, {}),
    );
    expect(runTexts(e, prefix)).toEqual(["Alpha beta ", "gamma Delta"]);
  });

  it("moves a lone block's runs by its start when a y-sync change only adds a mark", () => {
    // PR 3027 review 3, finding 1: a remote bold across the runs' boundary.
    const e = setup("<p>top</p><p>alpha beta gamma delta</p><p>end</p>");
    const st0 = pmdPageEditKey.getState(e.state)!;
    const p1 = topBlocks(e.state.doc)[1].pos;
    const prefix = [...st0.flowing].find(([, p]) => p === p1)![0];
    const json = e.state.doc.toJSON();
    json.content[1].content = [
      { type: "text", text: "alpha " },
      { type: "text", text: "beta gamma", marks: [{ type: "bold" }] },
      { type: "text", text: " delta" },
    ];
    const next = e.schema.nodeFromJSON(json);
    e.view.dispatch(
      e.state.tr.replaceWith(0, e.state.doc.content.size, next.content).setMeta(ySyncPluginKey, {}),
    );
    expect(runTexts(e, prefix)).toEqual(["alpha beta ", "gamma delta"]);
  });

  it("moves a lone block's runs by its start when the change runs past it", () => {
    // PR 3025 review 4, finding 1: top|A|end becomes top|end|A', so the one
    // changed range spans both blocks. Through it, A's runs would land on
    // "end"; by its start, they stay on A's letters.
    const e = setup("<p>top</p><p>alpha beta gamma delta</p><p>end</p>");
    const st0 = pmdPageEditKey.getState(e.state)!;
    const p1 = topBlocks(e.state.doc)[1].pos;
    const prefix = [...st0.flowing].find(([, p]) => p === p1)![0];
    const json = e.state.doc.toJSON();
    json.content[1].content[0].text = "alpha beta gamma deltaX";
    json.content = [json.content[0], json.content[2], json.content[1]];
    const next = e.schema.nodeFromJSON(json);
    e.view.dispatch(
      e.state.tr.replaceWith(0, e.state.doc.content.size, next.content).setMeta(ySyncPluginKey, {}),
    );
    expect(runTexts(e, prefix)).toEqual(["alpha beta ", "gamma delta"]);
  });
});
