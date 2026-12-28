/**
 * An AI write that would take a document past what can be synced is refused
 * before anything is written (#2618). `MAX_FILE_SIZE` is mocked to 16 KiB, which
 * makes `MAX_DOCUMENT_STATE_BYTES` 60 KiB.
 */

import { readdirSync, readFileSync } from "node:fs";
import type { Client } from "@modelcontextprotocol/client";
import type { Root } from "mdast";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock(import("../../src/shared/constants"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/shared/constants")>()),
  MAX_FILE_SIZE: 16 * 1024,
}));

import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { loadMarkdown } from "../../src/server/file-io/markdown.js";
import { mdParser } from "../../src/server/file-io/md-parser.js";
import { appendMdast } from "../../src/server/file-io/mdast-ydoc.js";
import { stampClaudeAuthorshipWholeDoc } from "../../src/server/mcp/authorship-stamp.js";
import { registerDocumentTools } from "../../src/server/mcp/document.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import {
  getOrCreateDocument,
  MAX_DOCUMENT_STATE_BYTES,
  removeDocument,
} from "../../src/server/yjs/provider.js";
import { Y_MAP_AUTHORSHIP } from "../../src/shared/constants.js";
import { directEditsOf } from "../../src/shared/direct-edits/record.js";
import { withInternal } from "../../src/shared/origins.js";
import { setReviewDirectEdits } from "../helpers/direct-edits.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch, registerTestCallerRecord } from "../helpers/ownership-caller.js";

registerTestCallerRecord();

const ID = "content-room";
let client: Client;
let close: (() => Promise<void>) | undefined;
let doc: Y.Doc;

const stateBytes = () => Y.encodeStateAsUpdate(doc).byteLength;

beforeEach(async () => {
  doc = getOrCreateDocument(ID);
  withInternal(doc, () => loadMarkdown(doc, `Start.\n\n${"y".repeat(50_000)}\n\n- one\n- two\n`));
  addDoc(ID, { id: ID, filePath: "/tmp/room.md", format: "md", readOnly: false, source: "file" });
  setActiveDocId(ID);
  ({ client, close } = await setupMcpServer([registerDocumentTools], {
    dispatch: ownershipTestDispatch,
  }));
});

afterEach(async () => {
  await close?.();
  close = undefined;
  removeDoc(ID);
  setActiveDocId(null);
  removeDocument(ID);
});

async function call(name: string, args: Record<string, unknown>) {
  return parseResult(await client.callTool({ name, arguments: args }));
}

it("an edit listed for review keeps no text when that would pass the limit", async () => {
  setReviewDirectEdits(true);
  try {
    const written = await call("tandem_edit", { from: 0, to: 0, newText: "z".repeat(6_500) });
    expect(written.error, JSON.stringify(written)).toBe(false);
    expect(directEditsOf(doc)).toMatchObject([{ before: null, after: [] }]);
    expect(stateBytes()).toBeLessThan(MAX_DOCUMENT_STATE_BYTES);
  } finally {
    setReviewDirectEdits(false);
  }
});

describe("an AI write near the size limit", () => {
  const big = "z".repeat(15_000);

  it.each([
    ["tandem_appendContent", { content: big }],
    ["tandem_edit", { from: 0, to: 0, newText: big }],
    ["tandem_editList", { op: "insertAfter", markdown: `- ${big}` }],
  ])("%s is refused with the document untouched", async (name, args) => {
    const text = extractText(doc);
    const at = name === "tandem_editList" ? { at: text.indexOf("one") } : {};
    const answer = await call(name, { ...args, ...at });
    expect(answer.code).toBe("FILE_TOO_LARGE");
    expect(answer.message).toMatch(/^Nothing was written: .* over the 0\.1 MB/);
    expect(extractText(doc)).toBe(text);
    expect(doc.getMap(Y_MAP_AUTHORSHIP).size).toBe(0);
  });

  it("counts what blocks cost, not their length", async () => {
    // 3 KB of Markdown, but a thousand paragraphs with a thousand authorship stamps.
    const answer = await call("tandem_appendContent", { content: "x\n\n".repeat(1000) });
    expect(answer.code).toBe("FILE_TOO_LARGE");
  });

  it("lets through what fits, and stays under the limit", async () => {
    expect(
      await call("tandem_appendContent", { content: "A paragraph.\n\nAnother." }),
    ).toMatchObject({ data: { appended: true, blockCount: 2 } });
    expect(await call("tandem_edit", { from: 0, to: 5, newText: "Begin again" })).toMatchObject({
      data: { edited: true },
    });
    const at = extractText(doc).indexOf("one");
    expect(
      await call("tandem_editList", { op: "insertAfter", at, markdown: "- a\n- b" }),
    ).toMatchObject({ data: { insertedCount: 2 } });
    expect(stateBytes()).toBeLessThan(MAX_DOCUMENT_STATE_BYTES);
  });

  it("hardly grows when an edit across two blocks moves a long one, here or in a browser", async () => {
    const browser = new Y.Doc();
    Y.applyUpdate(browser, Y.encodeStateAsUpdate(doc));
    new Y.UndoManager(browser.getXmlFragment("default"));
    doc.on("update", (u: Uint8Array) => Y.applyUpdate(browser, u, "provider"));
    const before = stateBytes();
    // "Start.\n\nyyy...": from inside the first paragraph into the 50 KB one.
    const to = extractText(doc).indexOf("y") + 2;
    expect(await call("tandem_edit", { from: 3, to, newText: "" })).toMatchObject({
      data: { edited: true },
    });
    expect(extractText(doc)).toMatch(/^Stayyy/);
    expect(stateBytes()).toBeLessThan(before + 1024);
    expect(Y.encodeStateAsUpdate(browser).byteLength).toBeLessThan(before + 1024);
    browser.destroy();
  });

  it("never refuses an edit that shortens the text", async () => {
    withInternal(doc, () => doc.getMap("filler").set("x", "f".repeat(20_000)));
    expect(stateBytes()).toBeGreaterThan(MAX_DOCUMENT_STATE_BYTES);
    expect(await call("tandem_edit", { from: 0, to: 5, newText: "Go" })).toMatchObject({
      data: { edited: true },
    });
  });
});

describe("the by-length bound", () => {
  // content-room.ts skips building the content when 256 bytes for each of its
  // own still fit, so no shape of Markdown may cost more than that.
  it.each([
    "x\n\n",
    "# x\n\n",
    "- x\n",
    "1. - x\n",
    "> x\n\n",
    "***\n",
    "`x`*y*",
    "[a](b)",
    "x  \n",
    "~~~\n~~~\n",
    "![](a)\n\n",
    "#\n",
    "-\n",
  ])("covers %j", (shape) => {
    const markdown = shape.repeat(400);
    const built = new Y.Doc();
    withInternal(built, () => appendMdast(built, mdParser.parse(markdown, { math: true }) as Root));
    stampClaudeAuthorshipWholeDoc(built);
    expect(Y.encodeStateAsUpdate(built).byteLength).toBeLessThan(markdown.length * 256);
  });

  it("covers a table", () => {
    const markdown = `|a|b|\n|-|-|\n${"|a|b|\n".repeat(400)}`;
    const built = new Y.Doc();
    withInternal(built, () => appendMdast(built, mdParser.parse(markdown, { math: true }) as Root));
    expect(Y.encodeStateAsUpdate(built).byteLength).toBeLessThan(markdown.length * 256);
  });
});

describe("every content-writing tool asks for room first", () => {
  const WRITERS =
    /\b(appendMdast|appendMarkdownTree|attachItems|replaceFlatRangeInElement|replaceFlatRangeAcrossBlocks)\(/;
  const strip = (source: string) => source.replace(/^\s*\/\/.*$/gm, "");

  it("in document.ts", () => {
    const source = strip(readFileSync("src/server/mcp/document.ts", "utf-8"));
    const tools = source.split(/server\.(?:tool|registerTool)\(/).slice(1);
    const writing = tools.filter((t) => WRITERS.test(t));
    expect(writing).toHaveLength(3);
    for (const tool of writing) {
      const asks = tool.search(/\b(noRoomFor\w+|itemsRefusal)\(/);
      expect(asks).toBeGreaterThan(-1);
      expect(asks).toBeLessThan(tool.search(WRITERS));
    }
    const itemsRefusal = source.slice(source.indexOf("function itemsRefusal("));
    expect(itemsRefusal.slice(0, itemsRefusal.indexOf("\n}"))).toContain("noRoomForItems(");
  });

  it("and no tool writes content from another file", () => {
    // The inbox's code is tool code too: it left `mcp/` when `awareness.ts`
    // was split, so its directory is scanned beside it.
    const callers = ["src/server/mcp", "src/server/inbox"].flatMap((dir) =>
      readdirSync(dir, { recursive: true, encoding: "utf-8" })
        .filter((f) => f.endsWith(".ts"))
        .filter((f) => {
          const source = strip(readFileSync(`${dir}/${f}`, "utf-8"));
          return WRITERS.test(source.replace(/function \w+\(/g, ""));
        })
        .map((f) => `${dir}/${f}`),
    );
    // `content-room.ts` builds into a scratch document.
    expect(callers.sort()).toEqual([
      "src/server/mcp/content-room.ts",
      "src/server/mcp/document.ts",
    ]);
  });
});
