/**
 * `session-text` (#2619): the worker writes a saved session's document out as
 * the same text a backup of the open document would hold. The worker cannot
 * import the format adapters, so this is what holds the two together.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { unsavedEditsText } from "../../../src/server/documents/keep-unsaved.js";
import { getAdapter } from "../../../src/server/file-io/index.js";
import {
  RESTORE_PARSE_BUDGET_MS,
  readSessionTextInWorker,
  shutdownMarkdownParser,
} from "../../../src/server/file-io/md-parse.js";
import { sessionText } from "../../../src/server/file-io/md-parse-worker.js";
import { mdParser } from "../../../src/server/file-io/md-parser.js";
import { mdastToYDoc } from "../../../src/server/file-io/mdast-ydoc.js";
import {
  markShuttingDown,
  resetShutdownStateForTests,
} from "../../../src/server/shutdown-state.js";
import { beginStartupRestore, clearStartupNotices } from "../../../src/server/startup-notices.js";
import { withInternal } from "../../../src/shared/origins.js";

const WORKER_TEST_TIMEOUT = 60_000;

const MARKDOWN =
  "---\ntitle: x\n---\n\n# Heading\n\nSome *text* with $a*b$ and $5.\n\n- [ ] a\n- b\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";

async function docFrom(format: "md" | "txt", content: string): Promise<Y.Doc> {
  const doc = new Y.Doc();
  const adapter = getAdapter(format);
  const prepared = await adapter.parse(content);
  withInternal(doc, () => adapter.apply(doc, prepared));
  return doc;
}

const base64 = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");

afterEach(() => {
  resetShutdownStateForTests();
  clearStartupNotices();
});

describe("session-text (#2619)", () => {
  it.each([
    ["md", MARKDOWN],
    ["md", `\uFEFF${MARKDOWN.replace(/\n/g, "\r\n")}`],
    ["txt", "one\ntwo\n\nthree"],
    ["txt", "\uFEFFone\r\ntwo\r\n"],
  ] as const)("matches the open document's backup text (%s)", async (format, content) => {
    const doc = await docFrom(format, content);
    const expected = unsavedEditsText(doc, format);
    expect(expected).toBeTruthy();
    expect(sessionText(base64(doc), format)).toBe(expected);
  });

  it("matches for a .pmd, whose `$` is never math", () => {
    const doc = new Y.Doc();
    const tree = mdParser.parse("Costs $*a*$ here, ~5~ or :kbd[x].\n", { math: false });
    withInternal(doc, () => mdastToYDoc(doc, tree));
    expect(sessionText(base64(doc), "pmd")).toBe(unsavedEditsText(doc, "pmd"));
  });

  it("refuses a format that has no backup text", () => {
    expect(() => sessionText(base64(new Y.Doc()), "html")).toThrow(/html/);
  });

  it(
    "runs in the worker",
    async () => {
      const doc = await docFrom("md", MARKDOWN);
      await expect(readSessionTextInWorker(base64(doc), "md")).resolves.toBe(
        unsavedEditsText(doc, "md"),
      );
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "is refused past its time limit",
    async () => {
      const doc = await docFrom("txt", "x");
      await expect(
        readSessionTextInWorker(base64(doc), "txt", { timeLimitMs: 1 }),
      ).rejects.toMatchObject({ code: "FILE_TOO_LARGE", reason: "parse-time" });
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "runs one at a time, and an open that boot restore waits for is not held past its budget",
    async () => {
      const state = base64(await docFrom("txt", "x"));
      const done: string[] = [];
      const first = readSessionTextInWorker(state, "txt").then(() => done.push("first"));
      const second = readSessionTextInWorker(state, "txt").then(() => done.push("second"));
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - RESTORE_PARSE_BUDGET_MS });
      beginStartupRestore();
      vi.useRealTimers();
      await expect(
        readSessionTextInWorker(state, "txt", {}, { blocksRestore: true }),
      ).rejects.toMatchObject({ code: "PARSE_BUSY" });
      expect(done).toEqual([]);
      await Promise.all([first, second]);
      expect(done).toEqual(["first", "second"]);
    },
    WORKER_TEST_TIMEOUT,
  );

  it(
    "is stopped by shutdown, as retryable",
    async () => {
      const doc = await docFrom("txt", "x");
      const running = readSessionTextInWorker(base64(doc), "txt");
      const outcome = expect(running).rejects.toMatchObject({ code: "PARSE_BUSY" });
      markShuttingDown();
      await shutdownMarkdownParser();
      await outcome;
    },
    WORKER_TEST_TIMEOUT,
  );
});
