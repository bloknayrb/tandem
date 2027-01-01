/**
 * Lists and quotes on the real samples (lists-and-quotes plan, L1): every
 * paragraph or heading inside a list, item or quote gets its runs from the
 * record, the same as a top-level one, unless the strip check withholds it.
 * (`minimal.pmd` is left out: it carries no fonts, so it has no pages to read.)
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc } from "../../../src/server/file-io/mdast-ydoc.js";
import { EDITOR_NODES, runsOf } from "../../../src/server/file-io/pmd/block-runs.js";
import { bodyText, parseContainer } from "../../../src/server/file-io/pmd/container.js";
import { loadPmd } from "../../../src/server/file-io/pmd/file.js";
import {
  PmdLayout,
  prepareForLayout,
  wasm,
} from "../../../src/server/file-io/pmd/layout-engine.js";
import { bodyPaths } from "../../../src/server/file-io/pmd/layout-hits.js";
import { editorBlocks } from "../../../src/server/file-io/pmd-block-text.js";
import { topBlockMap } from "../../../src/shared/pmd/block-map.js";
import {
  editorPath,
  layoutPathsOf,
  leavesOf,
  unitDigest,
} from "../../../src/shared/pmd/leaf-walk.js";

const module = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));
const DIRS = ["tests/fixtures/pmd-samples", "tests/fixtures/pmd"];

function nestedOf(path: string, edit: (src: string) => string = (x) => x) {
  const src = edit(readFileSync(path, "utf8"));
  const prepared = prepareForLayout(src);
  if (!prepared.ok) throw new Error("not laid out");
  const parsed = parseContainer(prepared.text);
  if (!parsed.ok) throw new Error("not a container");
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(src).tree);
  const editor = editorBlocks(doc);
  const layout = new PmdLayout(module, prepared.text);
  const runs = runsOf(layout.record(), bodyPaths(bodyText(parsed.container)), editor);
  const nested = leavesOf(editor.nodes ?? [], EDITOR_NODES).filter(
    (l) => l.path.length > 1 && l.node.text,
  );
  const kept = new Set(runs?.blocks.map((b) => b.digest));
  const missing = nested
    .filter((l) => !kept.has(unitDigest(l.node.text!.digest, l.context)))
    .map((l) => l.node.text!.text);
  return { nested: nested.length, missing };
}

/**
 * Each sample with a list or quote: how many leaves sit inside one, and the
 * text of any the strip check withholds (the garden's struck "second" is the
 * strike-through rule, as on a top-level paragraph). Counted 2027-01-01.
 */
const EXPECTED: [path: string, nested: number, withheld: string[]][] = [
  ["tests/fixtures/pmd-samples/1-service-agreement.pmd", 6, []],
  [
    "tests/fixtures/pmd-samples/2-garden-newsletter.pmd",
    8,
    ["Find out who has the second only wheelbarrow"],
  ],
  ["tests/fixtures/pmd-samples/7-everyday-plan.pmd", 20, []],
  ["tests/fixtures/pmd/article.pmd", 1, []],
  ["tests/fixtures/pmd/report.pmd", 6, []],
];

describe("lists and quotes in the samples get their runs", () => {
  it.each(EXPECTED)("%s", (path, nested, withheld) => {
    const out = nestedOf(path);
    expect(out.nested).toBe(nested);
    expect(out.missing).toEqual(withheld);
  });

  it("covers every sample that has a list or quote", () => {
    const listed = new Set(EXPECTED.map(([p]) => p));
    const others = DIRS.flatMap((d) =>
      readdirSync(d)
        .filter((n) => n.endsWith(".pmd") && n !== "minimal.pmd")
        .map((n) => `${d}/${n}`),
    ).filter((p) => !listed.has(p));
    for (const p of others) expect(nestedOf(p).nested, p).toBe(0);
  });
});

describe("a block in a list that is no leaf", () => {
  it("drops only itself, not its list's other items (PR 3027 review 5, finding 1)", () => {
    const line = "- Net the brassicas on the day they go in, not the day after.\n";
    const out = nestedOf("tests/fixtures/pmd-samples/2-garden-newsletter.pmd", (src) => {
      expect(src).toContain(line);
      return src.replace(line, `${line}  \`\`\`sh\n  make\n  \`\`\`\n`);
    });
    for (const text of [
      "Mulch early. The beds covered by the first of May needed half the water.",
      "Net the brassicas on the day they go in, not the day after.",
      "Slugs do not read the signs.",
    ])
      expect(out.missing).not.toContain(text);
  });
});

/** Each leaf's marker boxes, by its text, in the layout of `src`. */
function markersIn(src: string) {
  const prepared = prepareForLayout(src);
  if (!prepared.ok) throw new Error("not laid out");
  const parsed = parseContainer(prepared.text);
  if (!parsed.ok) throw new Error("not a container");
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(src).tree);
  const editor = editorBlocks(doc);
  const runs = runsOf(
    new PmdLayout(module, prepared.text).record(),
    bodyPaths(bodyText(parsed.container)),
    editor,
  );
  const byDigest = new Map(runs?.blocks.map((b) => [b.digest, b]));
  return (text: string) => {
    const l = leavesOf(editor.nodes ?? [], EDITOR_NODES).find((x) => x.node.text?.text === text);
    const b = l && byDigest.get(unitDigest(l.node.text!.digest, l.context));
    expect(b, text).toBeDefined();
    return b!.markers;
  };
}

describe("a list item's marker on a shaded ground", () => {
  it("gets no box, so no paper cover cuts the shading (PR 3027 review 6, finding 6)", () => {
    const gloves =
      "**Bring gloves.** The timber is rough and we only have six pairs that fit anybody.\n";
    let src = readFileSync("tests/fixtures/pmd-samples/2-garden-newsletter.pmd", "utf8");
    expect(src).toContain(gloves);
    src = src.replace(gloves, `${gloves}\n- first shaded item\n- second shaded item\n`);
    const markersOf = markersIn(src);
    expect(markersOf("first shaded item")).toBeUndefined();
    expect(markersOf("second shaded item")).toBeUndefined();
    // Outside the box, on plain paper, as before.
    expect(markersOf("Order seed potatoes")?.length).toBe(1);
  });
});

describe("a list item's marker goes with its leaf (option C)", () => {
  it("gives drawn list items their marker's box, and nothing else one", () => {
    const src = readFileSync("tests/fixtures/pmd-samples/7-everyday-plan.pmd", "utf8");
    const prepared = prepareForLayout(src);
    if (!prepared.ok) throw new Error("not laid out");
    const parsed = parseContainer(prepared.text);
    if (!parsed.ok) throw new Error("not a container");
    const doc = new Y.Doc();
    mdastToYDoc(doc, loadPmd(src).tree);
    const editor = editorBlocks(doc);
    const runs = runsOf(
      new PmdLayout(module, prepared.text).record(),
      bodyPaths(bodyText(parsed.container)),
      editor,
    );
    const byDigest = new Map(runs?.blocks.map((b) => [b.digest, b]));
    let items = 0;
    let tasks = 0;
    for (const l of leavesOf(editor.nodes ?? [], EDITOR_NODES)) {
      if (!l.node.text) continue;
      const b = byDigest.get(unitDigest(l.node.text.digest, l.context));
      if (!b) continue;
      const inItem = l.context.at(-1) === "listItem" && l.path.at(-1) === 0;
      if (!inItem) {
        expect(b.markers, l.node.text.text).toBeUndefined();
        continue;
      }
      // A task item's checkbox is drawn as rects: its box is their union.
      items++;
      if (l.context.includes("taskList") || b.markers?.[0]?.[4] === b.runs[0].baseline) tasks++;
      expect(b.markers?.length, l.node.text.text).toBe(1);
      const [page, left, right, top, bottom] = b.markers![0];
      const first = b.runs[0];
      // On the item's first line, left of its text, up to where that text starts.
      expect(page).toBe(first.page);
      expect(left).toBeLessThan(right);
      expect(right).toBeLessThanOrEqual(first.words[0][2]);
      expect(top).toBeLessThan(first.baseline);
      expect(bottom).toBeGreaterThanOrEqual(first.baseline);
    }
    // Its bullets and numbers, and its task items' checkboxes.
    expect(items).toBeGreaterThanOrEqual(17);
    expect(tasks).toBeGreaterThanOrEqual(7);
  });
});

describe("layoutPathsOf turns editorPath round", () => {
  it.each(EXPECTED.map(([p]) => p))("%s: every leaf with text has its path, and back", (path) => {
    const src = readFileSync(path, "utf8");
    const prepared = prepareForLayout(src);
    if (!prepared.ok) throw new Error("not laid out");
    const parsed = parseContainer(prepared.text);
    if (!parsed.ok) throw new Error("not a container");
    const doc = new Y.Doc();
    mdastToYDoc(doc, loadPmd(src).tree);
    const editor = editorBlocks(doc);
    const paths = bodyPaths(bodyText(parsed.container));
    const nodes = editor.nodes ?? [];
    const top = topBlockMap(editor.top, paths.kinds);
    const nested = new Map(paths.inner.map(([k, kinds]) => [k, kinds]));
    const leaves = leavesOf(nodes, EDITOR_NODES);
    const laid = layoutPathsOf(nodes, top, nested, EDITOR_NODES);
    expect(laid).toHaveLength(leaves.length);
    leaves.forEach((l, i) => {
      if (!l.node.text || l.node.empty) return;
      expect(laid[i], l.node.text.text).not.toBeNull();
      expect(editorPath(laid[i]!, nodes, top!, nested, EDITOR_NODES)?.path).toEqual(l.path);
    });
  });
});
