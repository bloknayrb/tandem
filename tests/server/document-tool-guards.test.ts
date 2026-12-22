/**
 * Three behaviours of the document tools that no test reached (#2631): each was
 * found by a mutation of the production line that left the whole suite green.
 * Every case goes through the registered tool, because the gap was in earlier
 * tests that re-implemented the flow instead of calling it.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { loadMarkdown } from "../../src/server/file-io/markdown.js";
import { extractText, registerDocumentTools } from "../../src/server/mcp/document.js";
import { getActiveDocId, getOpenDocs } from "../../src/server/mcp/document-service.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_AUTHORSHIP } from "../../src/shared/constants.js";
import type { AuthorshipRange } from "../../src/shared/types.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";

let client: Client;
let close: (() => Promise<void>) | undefined;
let run = 0;
let id = "";
let ydoc: Y.Doc;

function open(markdown: string): void {
  loadMarkdown(ydoc, markdown);
  addDoc(id, { id, filePath: `/tmp/${id}.md`, format: "md", readOnly: false, source: "file" });
  setActiveDocId(id);
}

type Body = { error: boolean; code?: string; message?: string };

async function call(tool: string, args: Record<string, unknown>): Promise<Body> {
  return parseResult(await client.callTool({ name: tool, arguments: args })) as Body;
}

/** The text each recorded Claude range covers, read back from the live document. */
function claudeText(): string[] {
  const text = extractText(ydoc);
  return [...ydoc.getMap(Y_MAP_AUTHORSHIP).values()].map((value) => {
    const entry = value as AuthorshipRange;
    expect(entry.author).toBe("claude");
    return text.slice(entry.range.from, entry.range.to);
  });
}

beforeEach(async () => {
  run++;
  id = `tool-guards-${run}`;
  ydoc = getOrCreateDocument(id);
  ({ client, close } = await setupMcpServer([registerDocumentTools], {
    dispatch: ownershipTestDispatch,
  }));
});

afterEach(async () => {
  await close?.();
  close = undefined;
  for (const openId of [...getOpenDocs().keys()]) removeDoc(openId);
});

describe("text Claude writes is recorded as Claude's", () => {
  it("tandem_edit records exactly the replacement text", async () => {
    open("Alpha beta gamma.\n");
    const body = await call("tandem_edit", { from: 6, to: 10, newText: "delta" });
    expect(body.error).toBe(false);
    expect(extractText(ydoc)).toBe("Alpha delta gamma.");
    expect(claudeText()).toEqual(["delta"]);
  });

  it("tandem_edit records nothing for a deletion", async () => {
    open("Alpha beta gamma.\n");
    await call("tandem_edit", { from: 5, to: 10, newText: "" });
    expect(extractText(ydoc)).toBe("Alpha gamma.");
    expect(claudeText()).toEqual([]);
  });

  it("tandem_editList records the new items and not the item they were put next to", async () => {
    open("- one\n- two\n");
    const at = extractText(ydoc).indexOf("one");
    const body = await call("tandem_editList", { at, op: "insertAfter", markdown: "- fresh" });
    expect(body.error).toBe(false);
    expect(claudeText()).toEqual(["fresh"]);
  });
});

describe("tandem_editList refuses an offset past the end", () => {
  // Resolving clamps to the last block, so without the check a stale offset
  // would remove the last item and report success.
  it("refuses one past the end and removes nothing", async () => {
    open("- one\n- two\n");
    const text = extractText(ydoc);
    const body = await call("tandem_editList", { at: text.length + 1, op: "remove" });
    expect(body.code).toBe("INVALID_RANGE");
    expect(extractText(ydoc)).toBe(text);
  });

  it("accepts the end itself, which is still inside the last item", async () => {
    open("- one\n- two\n");
    const body = await call("tandem_editList", { at: extractText(ydoc).length, op: "remove" });
    expect(body.error).toBe(false);
    expect(extractText(ydoc)).toBe("one");
  });
});

describe("tandem_switchDocument", () => {
  it("refuses a document that is not open and leaves the active one alone", async () => {
    open("Text.\n");
    const body = await call("tandem_switchDocument", { documentId: "not-open" });
    expect(body.code).toBe("NO_DOCUMENT");
    expect(getActiveDocId()).toBe(id);
  });
});
