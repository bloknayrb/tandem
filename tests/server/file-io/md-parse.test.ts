/**
 * The bounded markdown parse (#2610): a large file is parsed in a worker that
 * is refused, never crashes or freezes the server, past its memory, time and
 * depth limits, and produces the same document as the inline parse.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Table } from "mdast";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { getAdapter } from "../../../src/server/file-io/index.js";
import { loadMarkdown } from "../../../src/server/file-io/markdown.js";
import {
  asLimitError,
  INLINE_PARSE_MAX_CHARS,
  MAX_REPLY_CHARS,
  parseMarkdownTree,
  RESTORE_PARSE_BUDGET_MS,
} from "../../../src/server/file-io/md-parse.js";
import { mdParser } from "../../../src/server/file-io/md-parser.js";
import { stripPositionsAndMeasureDepth } from "../../../src/server/file-io/md-tree.js";
import { beginStartupRestore, endStartupRestore } from "../../../src/server/startup-notices.js";
import { MAX_DOCUMENT_STATE_BYTES } from "../../../src/server/yjs/provider.js";
import { withInternal } from "../../../src/shared/origins.js";
import { expectWithinMs } from "../../helpers/timing.js";

/** A document past the inline threshold, exercising most block and inline kinds. */
const LARGE = [
  "---\ntitle: x\n---\n\n# Heading\n\nSome *emphasis*, **strong**, `code` and a [link](https://x.co).\n\n",
  "- [ ] task\n- [x] done\n  - nested\n\n1. one\n2. two\n\n> quote\n> more\n\n",
  "| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst x = 1;\n```\n\n![img](a.png) after\n\n",
  "line with hard break  \nnext\n\n[^1]: footnote\n\n<div>html</div>\n\n",
]
  .join("")
  .repeat(Math.ceil((INLINE_PARSE_MAX_CHARS * 2) / 400));

const stateOf = (fill: (doc: Y.Doc) => void) => {
  const doc = new Y.Doc();
  doc.clientID = 1;
  withInternal(doc, () => fill(doc));
  return Y.encodeStateAsUpdate(doc);
};

const WORKER_TEST_TIMEOUT = 60_000;

describe("parseMarkdownTree (#2610)", () => {
  it(
    "the worker's tree builds the same Y.Doc as the inline parse",
    async () => {
      expect(LARGE.length).toBeGreaterThan(INLINE_PARSE_MAX_CHARS);
      const adapter = getAdapter("md");
      const prepared = await adapter.parse(LARGE);
      const viaWorker = stateOf((doc) => adapter.apply(doc, prepared));
      const inline = stateOf((doc) => loadMarkdown(doc, LARGE));
      expect(Buffer.from(viaWorker).equals(Buffer.from(inline))).toBe(true);
      // Applying the same tree again builds the same state: `mdastToYDoc` does
      // not mutate it (a reload measures, then swaps, from one `Prepared`).
      const again = stateOf((doc) => adapter.apply(doc, prepared));
      expect(Buffer.from(again).equals(Buffer.from(inline))).toBe(true);
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "keeps the event loop running while the worker parses",
    async () => {
      let ticks = 0;
      const timer = setInterval(() => ticks++, 5);
      await parseMarkdownTree("x\n\n".repeat(60_000));
      clearInterval(timer);
      expect(ticks).toBeGreaterThan(5);
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "refuses a file past the memory limit as FILE_TOO_LARGE, without crashing",
    async () => {
      // Refused at 64 MB plus the headroom, 576; this file needs over 1,600.
      // A watchdog does it, so a process-wide --max-old-space-size, which voids
      // `resourceLimits`, changes nothing.
      await expect(
        parseMarkdownTree("x\n\n".repeat(200_000), { heapLimitMb: 64 }),
      ).rejects.toMatchObject({ code: "FILE_TOO_LARGE", reason: "parse-memory" });
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "refuses a parse past the time limit",
    async () => {
      await expect(
        parseMarkdownTree("a_b c\n".repeat(30_000), { timeLimitMs: 50 }),
      ).rejects.toMatchObject({ code: "FILE_TOO_LARGE", reason: "parse-time" });
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "refuses a tree nested past the depth limit instead of hanging",
    async () => {
      const deep = `${"> ".repeat(3000)}x\n\n${"padding text\n\n".repeat(3000)}`;
      expect(deep.length).toBeGreaterThan(INLINE_PARSE_MAX_CHARS);
      await expect(parseMarkdownTree(deep)).rejects.toMatchObject({
        code: "FILE_TOO_LARGE",
        reason: "parse-depth",
      });
    },
    WORKER_TEST_TIMEOUT,
  );

  it("the inline path refuses a too-deep tree too", async () => {
    const deep = `${"> ".repeat(300)}x\n`;
    expect(deep.length).toBeLessThanOrEqual(INLINE_PARSE_MAX_CHARS);
    await expect(parseMarkdownTree(deep)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
      reason: "parse-depth",
    });
  });

  it("the worst known inline shape at the inline threshold parses quickly", async () => {
    // Emphasis resolution is quadratic inside one paragraph; the inline path
    // must stay small enough that its worst case cannot stall the event loop.
    const text = "*_ ".repeat(Math.floor(INLINE_PARSE_MAX_CHARS / 3));
    expect(text.length).toBeLessThanOrEqual(INLINE_PARSE_MAX_CHARS);
    const start = performance.now();
    await parseMarkdownTree(text);
    expectWithinMs(performance.now() - start, 1000, "the inline parse cannot stall the event loop");
  });

  it(
    "queues a burst of ordinary large parses instead of refusing them",
    async () => {
      // A `git checkout` under twenty open tabs: the queue is bounded by
      // characters waiting, not by a count (#2610 review).
      const text = "para\n\n".repeat(INLINE_PARSE_MAX_CHARS);
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () => parseMarkdownTree(text)),
      );
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    },
    WORKER_TEST_TIMEOUT,
  );

  it("boot restore's spent parse budget refuses as retryable PARSE_BUSY, never started", async () => {
    beginStartupRestore();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + RESTORE_PARSE_BUDGET_MS + 1);
    try {
      await expect(parseMarkdownTree("x\n\n".repeat(INLINE_PARSE_MAX_CHARS))).rejects.toMatchObject(
        { code: "PARSE_BUSY" },
      );
    } finally {
      clock.mockRestore();
      endStartupRestore();
    }
  });

  it(
    "a parse the restore budget cuts short is retryable PARSE_BUSY",
    async () => {
      // 50 ms of budget left; the worst inline shape outlasts it.
      beginStartupRestore();
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start + RESTORE_PARSE_BUDGET_MS - 50);
      try {
        await expect(parseMarkdownTree("*_ ".repeat(60_000))).rejects.toMatchObject({
          code: "PARSE_BUSY",
        });
      } finally {
        clock.mockRestore();
        endStartupRestore();
      }
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "a restore parse that had half its own limit or more and timed out is parse-time",
    async () => {
      // 60 ms of budget left against a 100 ms limit: a fair run, so not retried each boot.
      beginStartupRestore();
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start + RESTORE_PARSE_BUDGET_MS - 60);
      try {
        await expect(
          parseMarkdownTree("*_ ".repeat(60_000), { timeLimitMs: 100 }),
        ).rejects.toMatchObject({ code: "FILE_TOO_LARGE", reason: "parse-time" });
      } finally {
        clock.mockRestore();
        endStartupRestore();
      }
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "a reply over the cap is refused in the worker as parse-memory",
    async () => {
      await expect(
        parseMarkdownTree("word ".repeat(2_000), { inlineMaxChars: 0, maxReplyChars: 100 }),
      ).rejects.toMatchObject({ code: "FILE_TOO_LARGE", reason: "parse-memory" });
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "reads an uneven table the same way in the worker, with and without filling it up",
    async () => {
      const text = "| a | b |\n|---|---|\n| 1 |\n";
      for (const evenTables of [true, false]) {
        const viaWorker = await parseMarkdownTree(text, { inlineMaxChars: 0, evenTables });
        expect(viaWorker).toEqual(await parseMarkdownTree(text, { evenTables }));
        const [table] = viaWorker.children as Table[];
        expect(table.children[1].children).toHaveLength(evenTables ? 2 : 1);
      }
    },
    WORKER_TEST_TIMEOUT,
  );

  it("the reply cap is about three times the sync-state limit", () => {
    // Measured trees run 1 to 2 characters of JSON per byte of sync state, so
    // a reply over the cap belongs to a document that limit refuses anyway.
    expect(MAX_REPLY_CHARS).toBeGreaterThanOrEqual(3 * MAX_DOCUMENT_STATE_BYTES);
    expect(MAX_REPLY_CHARS).toBeLessThan(4 * MAX_DOCUMENT_STATE_BYTES);
  });

  it("maps only a stack overflow to parse-depth; another RangeError is parse-memory", () => {
    const overflow = new RangeError("Maximum call stack size exceeded");
    const length = new RangeError("Invalid string length");
    expect(asLimitError(overflow)).toMatchObject({ reason: "parse-depth" });
    expect(asLimitError(length)).toMatchObject({ reason: "parse-memory" });
    const other = new TypeError("x");
    expect(asLimitError(other)).toBe(other);
  });

  it("the md adapter refuses in apply, before any write, when parse skipped the tree", () => {
    const doc = new Y.Doc();
    const prepared = { format: "md" as const, content: "x", tree: null, issues: [] };
    expect(() => withInternal(doc, () => getAdapter("md").apply(doc, prepared))).toThrow(
      expect.objectContaining({ code: "FILE_TOO_LARGE" }),
    );
    expect(doc.getXmlFragment("default").length).toBe(0);
  });

  it("measures depth iteratively and strips positions", () => {
    const tree = mdParser.parse(`${"> ".repeat(5)}x\n`);
    expect(stripPositionsAndMeasureDepth(tree)).toBe(8);
    expect(JSON.stringify(tree)).not.toContain('"position"');
    type Chain = { children: Chain[] };
    const chain: Chain = { children: [] };
    let node = chain;
    for (let i = 0; i < 100_000; i++) {
      const child: Chain = { children: [] };
      node.children.push(child);
      node = child;
    }
    expect(stripPositionsAndMeasureDepth(chain)).toBe(100_001);
  });

  it("the worker bundle is built where md-parse.ts looks for it", () => {
    const config = readFileSync(
      fileURLToPath(new URL("../../../tsup.config.ts", import.meta.url)),
      "utf-8",
    );
    // The entries share the base `src/server`, so the worker lands at
    // `dist/server/file-io/md-parse-worker.js`, the bundled URL below.
    expect(config).toMatch(
      /entry: \[\s*"src\/server\/index\.ts",\s*"src\/server\/file-io\/md-parse-worker\.ts",/,
    );
    const source = readFileSync(
      fileURLToPath(new URL("../../../src/server/file-io/md-parse.ts", import.meta.url)),
      "utf-8",
    );
    expect(source).toContain('new URL("./file-io/md-parse-worker.js", import.meta.url)');
  });
});
