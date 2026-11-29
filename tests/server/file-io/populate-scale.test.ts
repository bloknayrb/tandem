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
 *   - hard-break normalization walked children with `element.get(i)`, the same
 *     walk from the start. Asserted: no `get` calls while normalizing.
 *   - md parse: two remark packages were quadratic in a long document or a long
 *     list. Asserted: the installed versions are at or above the fixed ones.
 *
 * The wall-clock bounds are regression guards around those, sized well above
 * the fixed code's time. Sizes stay at 10k–20k blocks: the md parser's working set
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

async function timedApply(format: "md" | "txt", content: string, doc = new Y.Doc()) {
  const adapter = getAdapter(format);
  const prepared = await adapter.parse(content);
  const start = performance.now();
  withInternal(doc, () => {
    adapter.apply(doc, prepared, { fileName: `scale.${format}` });
  });
  return { doc, elapsed: performance.now() - start };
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

    const { elapsed } = await timedApply("txt", text, doc);

    expect(bodyInserts).toBe(1);
    expect(body.length).toBe(N + 1); // the trailing "\n" yields a final empty line
    expectWithinMs(elapsed, 3_000, "txt populate is linear in line count (#2610)");
  });

  it("txt: reload over a large document keeps the single insert", async () => {
    const { doc } = await timedApply(
      "txt",
      rep(2_000, (i) => `old ${i}\n`),
    );
    const body = doc.getXmlFragment("default");
    const spy = vi.spyOn(Y.XmlFragment.prototype, "insert");
    await timedApply(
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
    // One transaction, as the importers run it: build the embed shape, then
    // normalize. Only the normalize call is spied and timed — the transaction's
    // end-of-life GC merge is Yjs's own cost (#2610's residual cause E).
    withInternal(doc, () => {
      doc.getXmlFragment("default").insert(0, [quote]);
      texts.forEach((t, i) => {
        t.insert(0, `a${i}`);
        if (i % 2 === 0) t.insertEmbed(t.length, new Y.XmlElement("hardBreak"));
      });
      getSpy.mockClear();
      const start = performance.now();
      normalizeHardBreaks([quote]);
      elapsed = performance.now() - start;
    });

    expect(getSpy).not.toHaveBeenCalled();
    const first = quote.get(0) as Y.XmlElement;
    expect(first.toArray().map(childKind)).toEqual(["text", "hardBreak", "text"]);
    expectWithinMs(elapsed, 3_000, "hard-break normalization is linear in child count (#2610)");
  });

  it("md: the two remark packages are at or above the versions that fixed their quadratic paths", () => {
    // Read by file path: both packages' `exports` maps refuse `./package.json`.
    const installed = (pkg: string): string =>
      JSON.parse(
        readFileSync(
          fileURLToPath(new URL(`../../../node_modules/${pkg}/package.json`, import.meta.url)),
          "utf-8",
        ),
      ).version;
    const atLeast = (version: string, floor: [number, number, number]) => {
      const parts = version.split(".").map(Number);
      for (let i = 0; i < 3; i++) {
        if (parts[i] !== floor[i]) return parts[i] > floor[i];
      }
      return true;
    };
    // 3.0.4 stopped taking `siblings.indexOf(parent)` per ancestor per text node.
    expect(atLeast(installed("mdast-util-find-and-replace"), [3, 0, 4])).toBe(true);
    // 2.1.0 stopped splicing the whole events array once per list item.
    expect(atLeast(installed("mdast-util-from-markdown"), [2, 1, 0])).toBe(true);
  });

  it("md: many paragraphs", async () => {
    const { doc, elapsed } = await timedApply(
      "md",
      rep(N, (i) => `para ${i}\n\n`),
    );
    expect(doc.getXmlFragment("default").length).toBe(N);
    expectWithinMs(elapsed, 10_000, "md parse + populate is linear in paragraph count (#2610)");
  });

  it("md: a long list whose items carry hard breaks", async () => {
    const { doc, elapsed } = await timedApply(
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
      "md long-list parse + populate is linear in item count (#2610)",
    );
  });
});
