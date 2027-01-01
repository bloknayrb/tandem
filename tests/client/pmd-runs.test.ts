/**
 * The block digest's two sides agree (ADR-063 rule 3): the server's, read
 * from the Y.Doc (`pmd-block-text.ts`), and the window's, read from the
 * ProseMirror nodes y-tiptap builds from that Y.Doc. Checked on the real open
 * path (a `.pmd` loaded with `loadPmd` and `mdastToYDoc`, where the server
 * writes fewer attributes than the window's schema fills in), and again after
 * the window writes edits back (when y-tiptap writes the full set).
 */
import { readFileSync } from "node:fs";
import { getSchema } from "@tiptap/core";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "@tiptap/y-tiptap";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildSchemaExtensions } from "../../src/client/editor/editor-extensions";
import {
  fetchModePage,
  loadRuns,
  loadStrippedPage,
  pairRuns,
  type RunBlock,
  textOfNode,
} from "../../src/client/utils/pmd-runs";
import { mdastToYDoc } from "../../src/server/file-io/mdast-ydoc";
import { loadPmd } from "../../src/server/file-io/pmd/file";
import { editorBlocks } from "../../src/server/file-io/pmd-block-text";
import { RAW_MARKDOWN_MARK } from "../../src/shared/constants";

const SAMPLES = [
  "tests/fixtures/pmd/article.pmd",
  "tests/fixtures/pmd/form.pmd",
  "tests/fixtures/pmd/invoice.pmd",
  "tests/fixtures/pmd/minimal.pmd",
  "tests/fixtures/pmd/report.pmd",
  "tests/fixtures/pmd-fidelity/fidelity.pmd",
];

const schema = getSchema(buildSchemaExtensions());

function serverDoc(path: string): Y.Doc {
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(readFileSync(path, "utf8")).tree);
  return doc;
}

function windowDoc(doc: Y.Doc) {
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment("default"), schema);
}

function bothSides(doc: Y.Doc) {
  const server = editorBlocks(doc);
  const pm = windowDoc(doc);
  const window = Array.from({ length: pm.childCount }, (_, i) => textOfNode(pm.child(i)));
  return { server, window, pm };
}

describe("block digest parity", () => {
  it("the schema still has every attribute and mark the digest reads", () => {
    expect(schema.nodes.heading.spec.attrs).toHaveProperty("level");
    for (const a of ["markdownHtml", "markdownRaw", "markdownFrontmatter"])
      expect(schema.nodes.paragraph.spec.attrs).toHaveProperty(a);
    // Every mark the server writes (`processInline` in `mdast-ydoc.ts`).
    for (const m of ["bold", "italic", "strike", "code", "link", RAW_MARKDOWN_MARK])
      expect(schema.marks).toHaveProperty(m);
  });

  it.each(SAMPLES)("agrees on every block of %s as loaded", (path) => {
    const { server, window } = bothSides(serverDoc(path));
    expect(window).toHaveLength(server.texts.length);
    let compared = 0;
    server.texts.forEach((t, i) => {
      expect(window[i]?.digest ?? null).toBe(t?.digest ?? null);
      if (t) compared++;
    });
    expect(compared).toBeGreaterThan(0);
  });

  it("agrees after the window edits blocks and y-tiptap writes them back", () => {
    const doc = serverDoc("tests/fixtures/pmd/article.pmd");
    const pm = windowDoc(doc);
    // The window adds a link and bold over each paragraph's first three characters.
    const link = schema.marks.link.create({ href: "https://example.com" });
    const bold = schema.marks.bold.create();
    const edited = schema.nodes.doc.create(
      null,
      Array.from({ length: pm.childCount }, (_, i) => {
        const c = pm.child(i);
        if (c.type.name !== "paragraph" || c.childCount === 0) return c;
        const text = c.textContent;
        return c.type.create(c.attrs, [
          schema.text(text.slice(0, 3), [link, bold]),
          ...(text.length > 3 ? [schema.text(text.slice(3))] : []),
        ]);
      }),
    );
    const back = new Y.Doc();
    prosemirrorToYXmlFragment(edited, back.getXmlFragment("default"));
    const { server, window } = bothSides(back);
    server.texts.forEach((t, i) => expect(window[i]?.digest ?? null).toBe(t?.digest ?? null));
    // The edit changed the digests of what it touched.
    const before = editorBlocks(serverDoc("tests/fixtures/pmd/article.pmd"));
    const changed = server.texts.filter((t, i) => t && t.digest !== before.texts[i]?.digest);
    expect(changed.length).toBeGreaterThan(0);
  });
});

function block(ordinal: number, digest: string, copy = 0, copies = 1): RunBlock {
  return { ordinal, digest, copies, copy, align: null, runs: [] };
}

describe("pairRuns", () => {
  it("pairs by digest, never by index", () => {
    const pairs = pairRuns(["a", "b", "c"], [block(0, "b"), block(1, "c")]);
    expect([...pairs.keys()]).toEqual([1, 2]);
    expect(pairs.get(1)?.digest).toBe("b");
  });

  it("pairs a repeated digest by which copy it was, even when the answer holds only some", () => {
    const both = pairRuns(["x", "x"], [block(0, "x", 0, 2), block(1, "x", 1, 2)]);
    expect([...both.entries()].map(([i, b]) => [i, b.copy])).toEqual([
      [0, 0],
      [1, 1],
    ]);
    // A page range that holds only the second copy: it goes to the second block.
    const later = pairRuns(["x", "y", "x"], [block(5, "x", 1, 2)]);
    expect([...later.keys()]).toEqual([2]);
  });

  it("pairs none of a digest once the editor holds another number of copies", () => {
    // The layout was of two copies; one was deleted since: the survivor gets no runs.
    expect(pairRuns(["x", "y"], [block(9, "x", 1, 2)]).size).toBe(0);
    expect(pairRuns(["x", "y"], [block(0, "x", 0, 2), block(1, "y")]).get(1)?.digest).toBe("y");
  });

  it("drops pairs that would cross (blocks swapped since the layout)", () => {
    const pairs = pairRuns(["p", "q", "r"], [block(0, "q"), block(1, "p"), block(2, "r")]);
    // q,p were swapped: only one of them can keep its runs, and r keeps its own.
    expect(pairs.size).toBe(2);
    expect(pairs.get(2)?.digest).toBe("r");
  });

  it("ignores blocks with no digest, and a copy out of range", () => {
    expect(pairRuns([null, "a"], [block(0, "a")]).get(1)?.digest).toBe("a");
    expect(pairRuns(["a"], [block(0, "a", 3, 1)]).size).toBe(0);
  });
});

describe("loadRuns", () => {
  it("never asks while the window's engine is off (dark)", async () => {
    const f = vi.fn();
    expect(await loadRuns("d", "k", 0, 1, f as unknown as typeof fetch)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("answers null for a stale key or another layout's answer", async () => {
    const reply = (status: number, body: unknown) =>
      vi.fn(async () => ({ ok: status === 200, json: async () => body }));
    const f409 = reply(409, {});
    expect(await loadRuns("d", "k", 0, 1, f409 as unknown as typeof fetch, true)).toBeNull();
    const other = reply(200, { key: "other", faces: [], blocks: [] });
    expect(await loadRuns("d", "k", 0, 1, other as unknown as typeof fetch, true)).toBeNull();
    const good = reply(200, { key: "k", faces: [], blocks: [] });
    expect(await loadRuns("d", "k", 0, 1, good as unknown as typeof fetch, true)).toEqual({
      key: "k",
      faces: [],
      blocks: [],
    });
  });
});

describe("loadStrippedPage", () => {
  const reply = (status: number, body: unknown) =>
    vi.fn(async () => ({ ok: status === 200, status, json: async () => body }));
  const page = (without: unknown, removed: unknown = [3]) => ({
    svg: "<svg x/>",
    hits: {},
    without,
    removed,
  });
  const ask = (f: unknown, without: number[] = [3], n = 0) =>
    loadStrippedPage("d", "k", n, without, f as typeof fetch, true);

  it("never asks while the window's engine is off, or for an empty list", async () => {
    const f = vi.fn();
    expect(await loadStrippedPage("d", "k", 0, [3], f as unknown as typeof fetch)).toBe("refused");
    expect(await ask(f, [])).toBe("refused");
    expect(f).not.toHaveBeenCalled();
  });

  it("takes the page only when the echo is the list it sent", async () => {
    const good = reply(200, page([3, 7]));
    expect(await ask(good, [3, 7], 1)).toEqual({
      ok: { svg: "<svg x/>", hits: {}, removed: [3] },
    });
    expect(String((good.mock.calls[0] as unknown[])[0])).toContain("without=3%2C7");
    for (const echo of [[3], [3, 8], "3,7", undefined])
      expect(await ask(reply(200, page(echo)), [3, 7], 1)).toBe("refused");
    for (const removed of [[9], "3", [3, "7"], [7, 3], [3, 3]])
      expect(await ask(reply(200, page([3, 7], removed)), [3, 7], 1)).toBe("refused");
    const whole = await ask(reply(200, page([3, 7], null)), [3, 7], 1);
    expect(typeof whole === "object" && whole.ok.removed).toBeNull();
  });

  it("names why a page did not come: stale, transient, refused, conflict, aborted", async () => {
    for (const [s, want] of [
      [409, "stale"],
      [404, "stale"],
      [503, "transient"],
      [500, "transient"],
      [400, "refused"],
      [403, "refused"],
      [413, "refused"],
      [422, "refused"],
    ] as const)
      expect(await ask(reply(s, page([3]))), String(s)).toBe(want);
    expect(await ask(reply(200, { ...page([3], null), conflict: true }))).toBe("conflict");
    expect(await ask(reply(200, { ...page([3]), hits: "x" }))).toBe("refused");
    expect(await ask(reply(200, { ...page([3]), svg: "<script/>" }))).toBe("refused");
    const down = vi.fn(async () => {
      throw new Error("down");
    });
    expect(await ask(down)).toBe("transient");
    const ctrl = new AbortController();
    ctrl.abort();
    expect(await loadStrippedPage("d", "k", 0, [3], down as typeof fetch, true, ctrl.signal)).toBe(
      "aborted",
    );
  });
});

describe("fetchModePage", () => {
  const reply = (status: number, body: unknown) =>
    vi.fn(async () => ({ ok: status === 200, status, json: async () => body }));

  it("makes the URL with the caller's maker, and names why not", async () => {
    const made: string[] = [];
    const make = (svg: string) => {
      made.push(svg);
      return `blob:${made.length}`;
    };
    const get = (f: unknown) => fetchModePage("d", "k", 2, make, f as typeof fetch);
    expect(await get(reply(200, { svg: "<svg y/>" }))).toEqual({
      ok: { url: "blob:1", hits: null },
    });
    expect(made).toEqual(["<svg y/>"]);
    // The page's click map, when it carries one (the mode's clicks on collapsed blocks).
    const hits = { rows: [[1, 2, 3, 0]], paths: [[4]] };
    expect(await get(reply(200, { svg: "<svg z/>", hits }))).toEqual({
      ok: { url: "blob:2", hits },
    });
    expect(await get(reply(200, { svg: "<p/>" }))).toBe("refused");
    expect(await get(reply(409, {}))).toBe("stale");
    expect(await get(reply(503, {}))).toBe("transient");
    expect(await get(reply(400, {}))).toBe("refused");
    expect(made).toHaveLength(2);
  });
});
