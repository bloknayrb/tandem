import type { Client } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { registerDocumentTools } from "../../src/server/mcp/document.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { anchoredRange } from "../../src/server/positions.js";
import { relPosToFlatOffset } from "../../src/server/rel-pos-flat.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import type { Annotation } from "../../src/shared/types.js";
import { clearOpenDocs, setupMarkdownDoc } from "../helpers/doc-service.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";
import { off } from "../helpers/positions.js";

/**
 * `tandem_edit` dismisses Claude's own pending annotation when it removes the
 * whole text, and never a user's (Bryan's decision 3), driven through the real
 * registered tool.
 */

let client: Client;
let close: (() => Promise<void>) | undefined;
let seq = 0;

function seed(ydoc: Y.Doc, id: string, text: string, extra: Partial<Annotation> = {}): void {
  const at = extractText(ydoc).indexOf(text);
  expect(at).toBeGreaterThanOrEqual(0);
  const anchored = anchoredRange(ydoc, off(at), off(at + text.length));
  if (!anchored.ok) throw new Error("anchor failed");
  ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, {
    id,
    author: "claude",
    type: "comment",
    audience: "outbound",
    range: anchored.range,
    relRange: anchored.relRange,
    content: "c",
    status: "pending",
    timestamp: 1,
    textSnapshot: text,
    ...extra,
  } as Annotation);
}

async function edit(ydoc: Y.Doc, target: string, newText: string) {
  const at = extractText(ydoc).indexOf(target);
  expect(at).toBeGreaterThanOrEqual(0);
  const res = parseResult(
    await client.callTool({
      name: "tandem_edit",
      arguments: { from: at, to: at + target.length, newText },
    }),
  );
  expect(res.error, JSON.stringify(res)).not.toBe(true);
  return res as { data?: { dismissedAnnotations?: string[] } } & Record<string, unknown>;
}

const get = (ydoc: Y.Doc, id: string) => ydoc.getMap(Y_MAP_ANNOTATIONS).get(id) as Annotation;

describe("tandem_edit auto-dismiss", () => {
  beforeEach(async () => {
    ({ client, close } = await setupMcpServer([registerDocumentTools, registerAnnotationTools], {
      dispatch: ownershipTestDispatch,
    }));
  });
  afterEach(async () => {
    clearOpenDocs();
    await close?.();
    close = undefined;
  });

  it("dismisses Claude's own record whose whole text it removes, and says so", async () => {
    const ydoc = setupMarkdownDoc(`ed-${++seq}`, "Alpha beta gamma.\n");
    seed(ydoc, "c1", "beta");
    const res = await edit(ydoc, "beta gamma", "delta");
    const rec = get(ydoc, "c1");
    expect(rec.status).toBe("dismissed");
    expect(rec.dismissReason).toBe("text-deleted");
    expect(rec.resolvedBy).toBe("claude");
    // Parked at a point: the old offsets now hold other text.
    expect(rec.range.from).toBe(rec.range.to);
    expect(JSON.stringify(res)).toContain("c1");
  });

  it("never dismisses a user's record, a partial overlap, or a note", async () => {
    const ydoc = setupMarkdownDoc(`ed-${++seq}`, "One two three four five.\n");
    seed(ydoc, "user", "two", { author: "user" });
    seed(ydoc, "partial", "four five");
    seed(ydoc, "note", "three", { type: "note", audience: "private" });
    const res = await edit(ydoc, "two three four", "x");
    expect(get(ydoc, "user").status).toBe("pending");
    expect(get(ydoc, "partial").status).toBe("pending");
    expect(get(ydoc, "note").status).toBe("pending");
    expect(JSON.stringify(res)).not.toContain("dismissedAnnotations");
  });

  it("keeps and re-anchors a record whose exact text the replacement puts back", async () => {
    const ydoc = setupMarkdownDoc(`ed-${++seq}`, "Alpha beta gamma.\n");
    seed(ydoc, "c1", "beta");
    await edit(ydoc, "beta gamma", "beta delta");
    const rec = get(ydoc, "c1");
    expect(rec.status).toBe("pending");
    const text = extractText(ydoc);
    const from = rec.relRange && relPosToFlatOffset(ydoc, rec.relRange.fromRel);
    const to = rec.relRange && relPosToFlatOffset(ydoc, rec.relRange.toRel);
    expect(text.slice(from ?? 0, to ?? 0)).toBe("beta");
  });

  it("strips a dead anchor when a cross-block edit removes the record's block", async () => {
    const ydoc = setupMarkdownDoc(`ed-${++seq}`, "First para.\n\nSecond para.\n\nThird para.\n");
    seed(ydoc, "c1", "Second para.");
    await edit(ydoc, "para.\nSecond para.\nThird", "x");
    const rec = get(ydoc, "c1");
    expect(rec.status).toBe("dismissed");
    expect(rec.dismissReason).toBe("text-deleted");
    if (rec.relRange) {
      expect(relPosToFlatOffset(ydoc, rec.relRange.fromRel)).not.toBeNull();
    }
  });
  it("keeps a record whose text is still in the replacement at a shifted offset", async () => {
    // The same predicate as the editor's: "fox" was not deleted.
    const ydoc = setupMarkdownDoc(`ed-${++seq}`, "The quick fox.\n");
    seed(ydoc, "c1", "fox");
    const res = await edit(ydoc, "The quick fox", "A quick fox");
    const rec = get(ydoc, "c1");
    expect(rec.status).toBe("pending");
    expect(JSON.stringify(res)).not.toContain("dismissedAnnotations");
    const from = rec.relRange && relPosToFlatOffset(ydoc, rec.relRange.fromRel);
    expect(from).toBe(extractText(ydoc).indexOf("fox"));
  });
});
