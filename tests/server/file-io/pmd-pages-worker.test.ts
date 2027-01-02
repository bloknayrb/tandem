/**
 * The pages worker answers every request, whatever went wrong in it: an error
 * that escaped `handle` would end the worker, and with it the kept layout of
 * every open `.pmd`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc, yDocToMdast } from "../../../src/server/file-io/mdast-ydoc.js";
import { loadPmd } from "../../../src/server/file-io/pmd/file.js";
import { editorBlocks } from "../../../src/server/file-io/pmd-block-text.js";
import { handle, MAX_RUN_TOKENS } from "../../../src/server/file-io/pmd-pages-worker.js";

describe("pmd pages worker", () => {
  it("answers an unexpected error as bad output instead of throwing out of the worker", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    // A module that is no module: PmdLayout's instantiation throws a TypeError.
    handle({ id: 6, kind: "init", module: {} } as unknown as Parameters<typeof handle>[0]);
    const message = {
      id: 7,
      kind: "layout",
      key: "k",
      text: "%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\nHello.\n%PMD:end\n",
    } as unknown as Parameters<typeof handle>[0];
    expect(handle(message)).toEqual({ id: 7, ok: false, failure: "bad-output" });
    // The error's name only: a message could quote the file.
    expect(quiet).toHaveBeenCalledWith("[pmd-pages] request failed:", expect.any(String));
    quiet.mockRestore();
  });

  it("reads a layout's font assets when it is laid out, only while faces are offered", async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const module = await WebAssembly.compile(
      readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")),
    );
    const ask = (m: object) => handle(m as Parameters<typeof handle>[0]);
    ask({ id: 1, kind: "init", module, fonts: true });
    const text = readFileSync(path.join(root, "tests/fixtures/pmd/report.pmd"), "utf8");
    const laid = ask({ id: 2, kind: "layout", key: "r", text });
    expect(laid).toMatchObject({ id: 2, ok: true });
    expect(ask({ id: 3, kind: "fonts-source", key: "nope", have: "" })).toEqual({
      id: 3,
      ok: false,
      failure: "gone",
    });
    const read = ask({ id: 4, kind: "fonts-source", key: "r", have: "" }) as {
      source: { ok: boolean; faceSet: string; assets: unknown[] };
    };
    expect(read.source.ok).toBe(true);
    expect(read.source.assets.length).toBeGreaterThan(0);
    const same = ask({ id: 5, kind: "fonts-source", key: "r", have: read.source.faceSet });
    expect(same).toMatchObject({ ok: true, source: { same: true } });
    // The layout is still kept: a page still draws.
    expect(ask({ id: 6, kind: "page", key: "r", index: 0 })).toMatchObject({ ok: true });
    // While faces are not offered, a layout keeps no font assets (and no text).
    ask({ id: 7, kind: "init", module, fonts: false });
    ask({ id: 8, kind: "layout", key: "d", text });
    expect(ask({ id: 9, kind: "fonts-source", key: "d", have: "" })).toEqual({
      id: 9,
      ok: true,
      source: { ok: false, reason: "font-asset" },
    });
  });

  it("lays out an edited file with a table without a single console line", async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const module = await WebAssembly.compile(
      readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")),
    );
    const ask = (m: object) => handle(m as Parameters<typeof handle>[0]);
    ask({ id: 1, kind: "init", module });
    const rows = Array.from({ length: 40 }, (_, i) => `| ${i} | b | c | d |\n`).join("");
    const diskText = readFileSync(
      path.join(root, "tests/fixtures/pmd/minimal.pmd"),
      "utf8",
    ).replace("%PMD:body\n", `%PMD:body\n| A | B | C | D |\n|---|---|---|---|\n${rows}\n`);
    const tree = loadPmd(diskText).tree;
    expect(tree.children[0].type).toBe("table");
    tree.children.push({ type: "paragraph", children: [{ type: "text", value: "An edit." }] });
    // The app logs every line this worker writes: 25 a row closed it (1.6.0).
    const spies = (["log", "info", "warn", "error"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    try {
      const laid = ask({
        id: 2,
        kind: "live",
        diskText,
        editedJson: JSON.stringify(tree),
        moduleTag: "0123456789abcdef",
        maxComments: 1000,
        maxBytes: 10_000_000,
        hits: false,
      });
      expect(laid).toMatchObject({ id: 2, ok: true });
      expect(spies.flatMap((s) => s.mock.calls)).toEqual([]);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("keeps a live job's runs under its token only, and forgets them with the layout", async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const module = await WebAssembly.compile(
      readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")),
    );
    const ask = (m: object) => handle(m as Parameters<typeof handle>[0]) as Record<string, any>;
    ask({ id: 1, kind: "init", module });
    const diskText = readFileSync(path.join(root, "tests/fixtures/pmd/article.pmd"), "utf8");
    const doc = new Y.Doc();
    mdastToYDoc(doc, loadPmd(diskText).tree);
    const live = (id: number, extra: object) =>
      ask({
        id,
        kind: "live",
        diskText,
        editedJson: JSON.stringify(yDocToMdast(doc)),
        moduleTag: "0123456789abcdef",
        maxComments: 1000,
        maxBytes: 10_000_000,
        hits: true,
        ...extra,
      });
    const runs = (id: number, token: string, key: string) =>
      ask({ id, kind: "runs", token, key, from: 0, count: 16 });
    // Dark: a job sent without runs keeps none.
    const dark = live(2, {});
    expect(runs(3, "t0", dark.key)).toMatchObject({ ok: false, failure: "gone" });
    const lit = live(4, { runs: { token: "t1", editor: editorBlocks(doc) } });
    // ADR-063 rule 7: the layout says how long it took.
    expect(lit.laidOut.layoutMs).toEqual(expect.any(Number));
    expect(lit.laidOut.layoutMs).toBeGreaterThanOrEqual(0);
    const got = runs(5, "t1", lit.key);
    expect(got.ok).toBe(true);
    expect(got.runs.blocks.length).toBeGreaterThan(10);
    expect(got.runs.blocks[0]).not.toHaveProperty("firstWord");
    // Drawn boxes come for the asked pages only (the drawn-covers follow-up).
    expect(got.runs.drawn.length).toBeGreaterThan(10);
    const later = ask({ id: 50, kind: "runs", token: "t1", key: lit.key, from: 1, count: 1 });
    const pagesOf = (d: [string, number[][]][]) =>
      new Set(d.flatMap(([, boxes]) => boxes.map((x) => x[0])));
    expect([...pagesOf(later.runs.drawn)]).toEqual([1]);
    expect(pagesOf(got.runs.drawn).has(0)).toBe(true);
    // Another token, or the same token for another key, holds nothing.
    expect(runs(6, "t2", lit.key)).toMatchObject({ failure: "gone" });
    expect(runs(7, "t1", "other")).toMatchObject({ failure: "gone" });
    // A layout whose runs could not be matched answers none, with the cause.
    const none = live(15, { runs: { token: "t9", editor: { top: [], texts: [] } } });
    expect(runs(16, "t9", none.key)).toMatchObject({
      ok: true,
      runs: { blocks: [], cause: "refused" },
    });
    // With hits off, the job keeps no runs even when asked to.
    const off = live(8, { hits: false, runs: { token: "t3", editor: editorBlocks(doc) } });
    expect(runs(9, "t3", off.key)).toMatchObject({ failure: "gone" });
    // A disk layout of the same text leaves the token's runs as they were matched.
    ask({ id: 10, kind: "layout", key: lit.key, text: diskText });
    expect(runs(11, "t1", lit.key)).toMatchObject({ ok: true });
    // Two documents holding the same text keep both their runs, up to
    // MAX_RUN_TOKENS for one layout, the oldest going first.
    live(20, { runs: { token: "u1", editor: editorBlocks(doc) } });
    expect(runs(21, "t1", lit.key)).toMatchObject({ ok: true });
    expect(runs(22, "u1", lit.key)).toMatchObject({ ok: true });
    for (let i = 2; i <= MAX_RUN_TOKENS; i++)
      live(22 + i, { runs: { token: `u${i}`, editor: editorBlocks(doc) } });
    expect(runs(30, "t1", lit.key)).toMatchObject({ failure: "gone" });
    expect(runs(31, "u1", lit.key)).toMatchObject({ ok: true });
    // A merge names the document's previous token, which goes at once.
    live(32, { runs: { token: "v1", editor: editorBlocks(doc), drop: "u2" } });
    expect(runs(33, "u2", lit.key)).toMatchObject({ failure: "gone" });
    expect(runs(34, "v1", lit.key)).toMatchObject({ ok: true });
    // A page without some blocks' words comes only from the request's own token.
    const withoutAll = got.runs.blocks.map((b: { ordinal: number }) => b.ordinal);
    const bare = (id: number, token: string, without: number[]) =>
      ask({ id, kind: "page-without", key: lit.key, token, index: 0, without });
    const page = bare(40, "v1", withoutAll);
    expect(page.ok).toBe(true);
    expect(page.removed.length).toBeGreaterThan(0);
    expect(page.svg.split("\n").filter((l: string) => l.startsWith("<g ")).length).toBeLessThan(
      ask({ id: 41, kind: "page", key: lit.key, index: 0 })
        .svg.split("\n")
        .filter((l: string) => l.startsWith("<g ")).length,
    );
    expect(bare(42, "nobody", withoutAll)).toMatchObject({ ok: false, failure: "gone" });
    expect(bare(43, "v1", [999_999])).toMatchObject({ ok: false, failure: "unknown-block" });
    ask({ id: 12, kind: "drop", key: lit.key });
    expect(runs(13, "t1", lit.key)).toMatchObject({ failure: "gone" });
    expect(runs(14, "u1", lit.key)).toMatchObject({ failure: "gone" });
  });
});
