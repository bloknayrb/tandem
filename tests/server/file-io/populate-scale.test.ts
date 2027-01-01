/**
 * Populate scale (#2610): open, upload and reload must not be quadratic in the
 * document's block count.
 *
 * Each superlinear cost #2610 found has a STRUCTURAL assertion here, because a
 * wall-clock bound alone depends on the machine and on what else the worker
 * pool is running:
 *
 *   - txt: `populateYDoc` inserted line by line. `Y.XmlFragment` keeps no search
 *     marker, so each `insert(fragment.length, …)` walked the list from the
 *     start. Asserted: the body fragment takes ONE insert.
 *   - hard-break normalization walked children with `element.get(i)` and
 *     re-inserted with `insert(i, …)`, the same walk from the start. Asserted:
 *     while normalizing, no `get` on any XML type, no `insert` into an existing
 *     element (only Yjs integrating each new empty hardBreak), and at most one
 *     `delete(i, 1)` per replaced text run; the pieces go in by `insertAfter`.
 *   - `extractText` (run by every open, in `buildResult`) walked the body with
 *     `fragment.get(i)`. Asserted: no `get` on the body while extracting.
 *   - md parse: two remark packages and micromark's GFM table extension were
 *     quadratic in a long document, a long list or a long table. Asserted: the
 *     installed versions are at or above the fixed ones. micromark 4.0.3 and
 *     micromark-core-commonmark 2.0.4 went quadratic the other way (repeated
 *     blockquotes, nested list items, setext headings), so those two carry
 *     CEILINGS: the installed versions must be below the first bad release.
 *     `package.json` `overrides` pins them; the shape tests at the end time each
 *     shape through a real open.
 *
 * The wall-clock bounds are regression guards around those, sized well above
 * the fixed code's time. Each times what an open runs: parse, apply and the
 * `extractText` that `buildResult` makes. Sizes stay at 10k–20k blocks: the md parser's working set
 * is linear but large (several KB of heap per tiny paragraph), and this file
 * shares the worker pool.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { normalizeHardBreaks } from "../../../src/server/file-io/hardbreak-normalize.js";
import { getAdapter } from "../../../src/server/file-io/index.js";
import { extractText } from "../../../src/server/mcp/document-model.js";
import { withInternal } from "../../../src/shared/origins.js";
import { expectWithinMs } from "../../helpers/timing.js";

const N = 20_000;
/** Smaller: each item is five mdast nodes and a hard break, and the parse dominates. */
const LIST_N = 10_000;
const rep = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join("");

/** Parse, apply and extract, timed together: the work an open does before it answers. */
async function timedOpen(format: "md" | "txt", content: string, doc = new Y.Doc()) {
  const adapter = getAdapter(format);
  const start = performance.now();
  const prepared = await adapter.parse(content);
  withInternal(doc, () => {
    adapter.apply(doc, prepared, { fileName: `scale.${format}` });
  });
  const text = extractText(doc);
  return { doc, text, elapsed: performance.now() - start };
}

/** A child's kind, for asserting the hard-break sibling shape. */
const childKind = (c: unknown) =>
  c instanceof Y.XmlText ? "text" : c instanceof Y.XmlElement ? c.nodeName : "other";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("populate scale (#2610)", () => {
  it("txt: one fragment insert for the whole body, not one per line", async () => {
    const text = rep(N, (i) => (i % 5 === 0 ? "\n" : i % 7 === 0 ? `# h${i}\n` : `line ${i}\n`));
    const doc = new Y.Doc();
    const body = doc.getXmlFragment("default");
    let bodyInserts = 0;
    const original = Y.XmlFragment.prototype.insert;
    vi.spyOn(Y.XmlFragment.prototype, "insert").mockImplementation(function (
      this: Y.XmlFragment,
      ...args: Parameters<Y.XmlFragment["insert"]>
    ) {
      if (this === body) bodyInserts += 1;
      return original.apply(this, args);
    });

    const { elapsed } = await timedOpen("txt", text, doc);

    expect(bodyInserts).toBe(1);
    expect(body.length).toBe(N + 1); // the trailing "\n" yields a final empty line
    expectWithinMs(
      elapsed,
      3_000,
      "txt parse + populate + extract is linear in line count (#2610)",
    );
  });

  it("txt: reload over a large document keeps the single insert", async () => {
    const { doc } = await timedOpen(
      "txt",
      rep(2_000, (i) => `old ${i}\n`),
    );
    const body = doc.getXmlFragment("default");
    const spy = vi.spyOn(Y.XmlFragment.prototype, "insert");
    await timedOpen(
      "txt",
      rep(2_000, (i) => `new ${i}\n`),
      doc,
    );
    expect(spy.mock.contexts.filter((ctx) => ctx === body)).toHaveLength(1);
    expect(extractText(doc).startsWith("new 0\nnew 1\n")).toBe(true);
  });

  it("hard-break normalization never indexes into the container", () => {
    const doc = new Y.Doc();
    const quote = new Y.XmlElement("blockquote");
    const texts: Y.XmlText[] = [];
    const paragraphs = Array.from({ length: N }, () => {
      const p = new Y.XmlElement("paragraph");
      const t = new Y.XmlText();
      p.insert(0, [t]);
      texts.push(t);
      return p;
    });
    quote.insert(0, paragraphs);

    let elapsed = 0;
    const getSpy = vi.spyOn(Y.XmlFragment.prototype, "get");
    const insertSpy = vi.spyOn(Y.XmlFragment.prototype, "insert");
    const deleteSpy = vi.spyOn(Y.XmlFragment.prototype, "delete");
    // One transaction, as the importers run it: build the embed shape, then
    // normalize. Only the normalize call is spied and timed — the transaction's
    // end-of-life GC merge is Yjs's own cost (#2610's residual cause E).
    withInternal(doc, () => {
      doc.getXmlFragment("default").insert(0, [quote]);
      texts.forEach((t, i) => {
        t.insert(0, `a${i}`);
        if (i % 2 === 0) t.insertEmbed(t.length, new Y.XmlElement("hardBreak"));
      });
      for (const spy of [getSpy, insertSpy, deleteSpy]) spy.mockClear();
      const start = performance.now();
      normalizeHardBreaks([quote]);
      elapsed = performance.now() - start;
    });

    expect(getSpy).not.toHaveBeenCalled();
    // No index walk: the pieces go in by `insertAfter`. The `insert` calls that
    // remain are Yjs's own, integrating each new (empty) hardBreak element's
    // prelim content into that element, never an insert into the paragraph or
    // the quote. The one indexed call allowed is the paragraph-local
    // `delete(i, 1)` of each replaced run.
    expect(
      insertSpy.mock.calls.every(([index, content]) => index === 0 && content.length === 0),
    ).toBe(true);
    expect(
      insertSpy.mock.contexts.every(
        (ctx) => ctx instanceof Y.XmlElement && ctx.nodeName === "hardBreak",
      ),
    ).toBe(true);
    const replacedRuns = N / 2;
    expect(deleteSpy.mock.calls.length).toBeLessThanOrEqual(replacedRuns);
    expect(deleteSpy.mock.calls.every(([, length]) => length === 1)).toBe(true);
    expect(deleteSpy.mock.contexts).not.toContain(quote);
    const first = quote.get(0) as Y.XmlElement;
    expect(first.toArray().map(childKind)).toEqual(["text", "hardBreak", "text"]);
    expectWithinMs(elapsed, 3_000, "hard-break normalization is linear in child count (#2610)");
  });

  it("a paragraph of thousands of links is written in a few passes, not link by link", async () => {
    const insert = vi.spyOn(Y.XmlText.prototype, "insert");
    const applyDelta = vi.spyOn(Y.XmlText.prototype, "applyDelta");
    // The shape of the Windows report: 10,000 of these blocked the server for over two minutes.
    const { text } = await timedOpen(
      "md",
      rep(2_000, (i) => `[link ${i}](#large) and *some* **bold** text `),
    );
    expect(text.startsWith("link 0 and some bold text link 1")).toBe(true);
    expect(insert).not.toHaveBeenCalled();
    expect(applyDelta.mock.calls.length).toBeLessThanOrEqual(7); // One, and one per kind of mark.
  });

  it("extractText never indexes into the body", async () => {
    const { doc } = await timedOpen(
      "md",
      rep(N, (i) => (i % 3 === 0 ? `# h${i}\n\n` : `para ${i}  \nnext\n\n`)),
    );
    const body = doc.getXmlFragment("default");
    const getSpy = vi.spyOn(Y.XmlFragment.prototype, "get");
    const start = performance.now();
    const text = extractText(doc);
    const elapsed = performance.now() - start;
    expect(getSpy.mock.contexts.filter((ctx) => ctx === body)).toHaveLength(0);
    expect(body.length).toBe(N);
    expect(text.startsWith("# h0\npara 1\nnext")).toBe(true);
    expectWithinMs(elapsed, 2_000, "extractText is linear in block count (#2610)");
  });

  it("md: every installed copy of the markdown parser packages is within its fixed range", () => {
    // Read from package-lock.json's `packages` map, whose keys name every
    // installed copy at any nesting depth (`node_modules/a/node_modules/b/...`).
    // Every copy counts, not only the hoisted one: a nested older copy under an
    // importer is the one that importer loads, and `npm ci` installs exactly
    // the lockfile.
    const lock = JSON.parse(
      readFileSync(fileURLToPath(new URL("../../../package-lock.json", import.meta.url)), "utf-8"),
    ) as { packages: Record<string, { version?: string }> };
    const copies = (pkg: string): string[] =>
      Object.entries(lock.packages)
        .filter(([key]) => key === `node_modules/${pkg}` || key.endsWith(`/node_modules/${pkg}`))
        .map(([, entry]) => entry.version ?? "");
    // Semver order on the release triple; a prerelease of the floor itself is
    // below it, and build metadata is ignored.
    const atLeast = (version: string, floor: [number, number, number]) => {
      const [core, prerelease] = version.split("+")[0].split(/-(.*)/s);
      const parts = core.split(".").map((n) => Number.parseInt(n, 10));
      if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n))) return false;
      for (let i = 0; i < 3; i++) {
        if (parts[i] !== floor[i]) return parts[i] > floor[i];
      }
      return prerelease === undefined;
    };
    for (const [pkg, floor] of [
      // 3.0.4 stopped taking `siblings.indexOf(parent)` per ancestor per text node.
      ["mdast-util-find-and-replace", [3, 0, 4]],
      // 2.1.0 stopped splicing the whole events array once per list item.
      ["mdast-util-from-markdown", [2, 1, 0]],
      // 2.1.2 made GFM table rows linear: 2.1.1 took 9.7 s for 50 KB of rows.
      ["micromark-extension-gfm-table", [2, 1, 2]],
    ] as const) {
      const versions = copies(pkg);
      expect(versions.length, `${pkg} is not installed`).toBeGreaterThan(0);
      for (const v of versions) expect(atLeast(v, [...floor]), `${pkg}@${v}`).toBe(true);
    }
    // Ceilings, not floors: micromark 4.0.3 and micromark-core-commonmark 2.0.4
    // moved `document.js` and setext headings onto `micromark-util-edit-map`,
    // whose `consume` copies the WHOLE events array on every call. Repeated
    // blockquotes (`> x\n\n`) and nested list items (`- -\n`) became quadratic:
    // 100 KB took 70 s and 113 s, against about 1 s on 4.0.2 / 2.0.3 (#2610).
    // Raise a ceiling only after the shape tests below pass on the new version.
    for (const [pkg, firstBad] of [
      ["micromark", [4, 0, 3]],
      ["micromark-core-commonmark", [2, 0, 4]],
    ] as const) {
      const versions = copies(pkg);
      expect(versions.length, `${pkg} is not installed`).toBeGreaterThan(0);
      for (const v of versions) {
        // Release triple only, and an unparsable version fails: for a ceiling,
        // `atLeast`'s "false when unsure" would read as a pass, and a
        // prerelease of the bad version carries its code.
        const triple = /^(\d+)\.(\d+)\.(\d+)(?:[-+]|$)/.exec(v);
        expect(triple, `${pkg}@${v} has no parsable version`).not.toBeNull();
        const release = triple ? `${triple[1]}.${triple[2]}.${triple[3]}` : "";
        expect(
          atLeast(release, [...firstBad]),
          `${pkg}@${v} is quadratic on blockquotes (#2610)`,
        ).toBe(false);
      }
    }
    expect(atLeast("3.0.4-rc.1", [3, 0, 4])).toBe(false);
    expect(atLeast("3.0.10+build.1", [3, 0, 4])).toBe(true);
    expect(atLeast("2.0.9", [2, 1, 0])).toBe(false);
  });

  it("md: many paragraphs", async () => {
    const { doc, elapsed } = await timedOpen(
      "md",
      rep(N, (i) => `para ${i}\n\n`),
    );
    expect(doc.getXmlFragment("default").length).toBe(N);
    expectWithinMs(
      elapsed,
      10_000,
      "md parse + populate + extract is linear in paragraph count (#2610)",
    );
  });

  it("md: a long list whose items carry hard breaks", async () => {
    const { doc, elapsed } = await timedOpen(
      "md",
      rep(LIST_N, (i) => `- **a${i}**  \n  b${i}\n`),
    );
    const list = doc.getXmlFragment("default").get(0) as Y.XmlElement;
    expect(list.nodeName).toBe("bulletList");
    expect(list.length).toBe(LIST_N);
    const para = (list.get(LIST_N - 1) as Y.XmlElement).get(0) as Y.XmlElement;
    expect(para.toArray().map(childKind)).toEqual(["text", "hardBreak", "text"]);
    expectWithinMs(
      elapsed,
      10_000,
      "md long-list parse + populate + extract is linear in item count (#2610)",
    );
  });

  // The parser shapes behind the version pins above, timed through a real open.
  // Each is far over budget on the version it guards against.
  for (const [name, text, blocks] of [
    // micromark-extension-gfm-table 2.1.1: about 22 s at this size.
    [
      "a GFM table of many rows",
      `| a | b |\n|---|---|\n${rep(LIST_N, (i) => `| ${i} | x |\n`)}`,
      1,
    ],
    // micromark 4.0.3 / core-commonmark 2.0.4: tens of seconds at these sizes.
    ["many one-line blockquotes", rep(N, (i) => `> q${i}\n\n`), N],
    ["many nested list items", rep(N, () => "- -\n"), 1],
    ["many setext headings", rep(N, (i) => `h${i}\n---\n\n`), N],
  ] as const) {
    it(`md: ${name}`, async () => {
      const { doc, elapsed } = await timedOpen("md", text);
      expect(doc.getXmlFragment("default").length).toBe(blocks);
      expectWithinMs(elapsed, 10_000, `md ${name}: parse is linear (#2610)`);
    });
  }
});
