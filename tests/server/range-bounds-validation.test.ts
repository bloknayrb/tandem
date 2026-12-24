/**
 * #1752 — caller-supplied offsets must not reach a Y.Doc write or the
 * annotation store unvalidated.
 *
 * The unit-level rules live in `positions.test.ts`. This file pins the
 * BOUNDARY: the real MCP tool registrations. The reload remap, the one caller
 * exempt from the surrogate rule (its offsets are STORED), is covered in
 * `reload-remap.test.ts`.
 *
 * Why tool-level and not just `validateRange`: a clamp planted at
 * `document-store.anchorRange` — a `Math.min` — passes every
 * `tandem_edit` and `tandem_getContext` case while `tandem_comment` still spans
 * to end-of-document. `tandem_comment` is the only MCP annotation creator, so
 * it is the case that discriminates.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { populateYDoc, registerDocumentTools } from "../../src/server/mcp/document.js";
import { extractText } from "../../src/server/mcp/document-model.js";
import { getDocumentStore } from "../../src/server/mcp/document-store.js";
import { registerNavigationTools } from "../../src/server/mcp/navigation.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";
import { off } from "../helpers/positions.js";

// ---------------------------------------------------------------------------
// MCP tool boundary
// ---------------------------------------------------------------------------

let client: Client;
let close: (() => Promise<void>) | undefined;
const registered: string[] = [];

function setupDoc(id: string, text: string) {
  const ydoc = getOrCreateDocument(id);
  populateYDoc(ydoc, text);
  addDoc(id, { id, filePath: `/tmp/${id}.md`, format: "md", readOnly: false, source: "file" });
  setActiveDocId(id);
  registered.push(id);
  return ydoc;
}

describe("MCP tool boundary rejects out-of-range offsets", () => {
  beforeEach(async () => {
    ({ client, close } = await setupMcpServer(
      [registerDocumentTools, registerAnnotationTools, registerNavigationTools],
      { dispatch: ownershipTestDispatch },
    ));
  });

  afterEach(async () => {
    for (const id of registered.splice(0)) removeDoc(id);
    await close?.();
    close = undefined;
  });

  it("tandem_edit(6, 99999) is refused and the document is unchanged", async () => {
    const ydoc = setupDoc("bounds-edit", "First paragraph here\nSecond paragraph\nThird para");
    const before = extractText(ydoc);
    const res = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 6, to: 99999, newText: "X" },
      }),
    );
    expect(res.error).toBe(true);
    expect(res.code).toBe("INVALID_RANGE");
    expect(res.details?.reason).toBe("out-of-bounds");
    expect(extractText(ydoc)).toBe(before);
  });

  it("tandem_edit(-7, 5) is refused and the document is unchanged", async () => {
    const ydoc = setupDoc("bounds-edit-neg", "Alpha beta gamma\nDelta");
    const before = extractText(ydoc);
    const res = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: -7, to: 5, newText: "Z" },
      }),
    );
    expect(res.error).toBe(true);
    expect(res.code).toBe("INVALID_RANGE");
    expect(res.details?.reason).toBe("out-of-bounds");
    expect(extractText(ydoc)).toBe(before);
  });

  it("tandem_edit(1.5, 3) is refused by the SCHEMA (.int()), before any handler runs", async () => {
    // Stated explicitly because the spec allows either answer: `.int()` on the
    // three live schema sites means the MCP SDK rejects it as a protocol error
    // rather than the handler returning INVALID_RANGE.
    const ydoc = setupDoc("bounds-edit-frac", "Alpha beta gamma\nDelta");
    const before = extractText(ydoc);
    const res = (await client.callTool({
      name: "tandem_edit",
      arguments: { from: 1.5, to: 3, newText: "Z" },
    })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    // A protocol-level -32602, surfaced as an isError envelope rather than an
    // INVALID_RANGE from the handler. Stated because the spec permits either.
    expect(res.isError).toBe(true);
    // -32602 (JSON-RPC InvalidParams) and no INVALID_RANGE say the schema, not
    // the handler, refused; naming `from` and an int complaint say it refused
    // for THIS reason, not some other argument. The rest of the wording is
    // Zod's (it changed with zod 4) and deliberately left unpinned.
    const text = res.content[0]?.text ?? "";
    expect(text).toMatch(/-32602/);
    expect(text).not.toContain("INVALID_RANGE");
    expect(text).toMatch(/\bfrom\b/);
    expect(text).toMatch(/\bint/i);
    expect(extractText(ydoc)).toBe(before);
  });

  it("tandem_edit(n, n, 'x') INSERTS at n — point insertion is a supported capability", async () => {
    // `replaceFlatRangeInElement` guards only its DELETE on `to > from` and
    // always inserts, so this has always worked and is the only mid-document
    // insert path (`tandem_appendContent` appends at the document END and is
    // markdown-only). A blanket `from === to` refusal removed it with no
    // replacement.
    const ydoc = setupDoc("bounds-edit-point", "Alpha beta gamma");
    const res = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 5, to: 5, newText: " INSERTED" },
      }),
    );
    expect(res.error).toBe(false);
    expect(res.data?.edited).toBe(true);
    expect(extractText(ydoc)).toBe("Alpha INSERTED beta gamma");
  });

  it("tandem_edit(n, n) with a textSnapshot is refused rather than relocated", async () => {
    // The collision between point insertion and the standing "always pass
    // textSnapshot" rule, and it is destructive if allowed through: a
    // zero-length range slices to "", which never equals a non-empty snapshot,
    // so staleness fires and RANGE_MOVED names the span of the SNAPSHOT TEXT.
    // An agent following the documented retry then replaces those 18 characters
    // with newText — it asked to insert and got a deletion, having obeyed both
    // documented rules.
    const ydoc = setupDoc("bounds-edit-point-snap", "Revenue hit the $42,500 figure last year");
    const before = extractText(ydoc);
    const res = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: {
          from: 16,
          to: 16,
          newText: "roughly ",
          textSnapshot: "the $42,500 figure",
        },
      }),
    );
    expect(res.error).toBe(true);
    expect(res.code).toBe("INVALID_ARGUMENT");
    expect(res.code).not.toBe("RANGE_MOVED");
    expect(res.message).toMatch(/omit textsnapshot/i);
    expect(extractText(ydoc)).toBe(before);
  });

  it("tandem_edit(n, n, '') is the one genuine no-op and reports reason 'empty'", async () => {
    const ydoc = setupDoc("bounds-edit-noop", "Alpha beta gamma");
    const before = extractText(ydoc);
    const res = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 5, to: 5, newText: "" },
      }),
    );
    expect(res.error).toBe(true);
    expect(res.code).toBe("INVALID_RANGE");
    expect(res.details?.reason).toBe("empty");
    expect(extractText(ydoc)).toBe(before);
  });

  it("tandem_edit(1, 1, 'x') inside a heading prefix is still HEADING_OVERLAP", async () => {
    // The heading check runs AFTER the text-side checks, so `allowEmpty` (which
    // point insertion needs) must not swallow it: an empty range inside `"## "`
    // still answers HEADING_OVERLAP, exactly as master did.
    const ydoc = setupDoc("bounds-edit-point-heading", "## Head\nBody text");
    const before = extractText(ydoc);
    const res = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 1, to: 1, newText: "x" },
      }),
    );
    expect(res.error).toBe(true);
    expect(res.code).toBe("INVALID_RANGE");
    expect(res.message).toMatch(/heading markup/i);
    expect(extractText(ydoc)).toBe(before);
  });

  it("tandem_getContext(5, 5) succeeds — a zero-length context query is legitimate", async () => {
    // `allowEmpty: true` at the getContext call site was unpinned; nothing
    // stopped a later tidy from dropping it and turning every cursor-position
    // context read into INVALID_RANGE.
    setupDoc("bounds-ctx-point", "Alpha beta gamma\nDelta");
    const res = parseResult(
      await client.callTool({ name: "tandem_getContext", arguments: { from: 5, to: 5 } }),
    );
    expect(res.error).toBe(false);
  });

  it("tandem_edit splitting a surrogate pair is refused, and writes no U+FFFD", async () => {
    const ydoc = setupDoc("bounds-edit-emoji", "Hello \u{1F44B} world");
    const before = extractText(ydoc);
    expect(before).toBe("Hello \u{1F44B} world");
    const res = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 7, to: 9, newText: "X" },
      }),
    );
    expect(res.error).toBe(true);
    expect(res.code).toBe("INVALID_RANGE");
    expect(res.details?.reason).toBe("surrogate");
    expect(extractText(ydoc)).toBe(before);
    expect(extractText(ydoc)).not.toContain("�");
  });

  it("tandem_getContext(-1, 5) is refused rather than clamped", async () => {
    setupDoc("bounds-ctx", "Alpha beta gamma\nDelta");
    const res = parseResult(
      await client.callTool({ name: "tandem_getContext", arguments: { from: -1, to: 5 } }),
    );
    expect(res.error).toBe(true);
    expect(res.code).toBe("INVALID_RANGE");
    expect(res.details?.reason).toBe("out-of-bounds");
  });

  it("tandem_comment(6, 99999) is refused and adds NOTHING to the annotation map", async () => {
    const ydoc = setupDoc("bounds-comment", "Alpha beta gamma\nDelta");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    expect(map.size).toBe(0);
    const res = parseResult(
      await client.callTool({
        name: "tandem_comment",
        arguments: { from: 6, to: 99999, text: "past the end" },
      }),
    );
    expect(res.error).toBe(true);
    expect(res.code).toBe("INVALID_RANGE");
    expect(res.details?.reason).toBe("out-of-bounds");
    // The discriminating assertion: a clamp at document-store.anchorRange would
    // pass every case above and still store a range spanning to end-of-document.
    expect(map.size).toBe(0);
  });

  it("LOGS the authorship stamp it skips after an edit, instead of dropping it silently", async () => {
    // `stampClaudeRange` returns silently on `!ok`, and that stays the
    // behaviour — the edit itself landed, so a missing overlay entry is
    // cosmetic. What is NOT cosmetic is the skip being invisible: the argument
    // for silence covers `surrogate` only, while `out-of-bounds` there would
    // mean the caller derived `from + newText.length` against a document state
    // it did not just write.
    //
    // Reaching it: the document holds a lone LOW surrogate at index 2, and
    // `newText` ends on a lone HIGH one. After the edit the two are adjacent, so
    // the stamp's end offset lands exactly between them.
    const ydoc = setupDoc("bounds-stamp-log", "ab\uDE00cd");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = parseResult(
        await client.callTool({
          name: "tandem_edit",
          arguments: { from: 0, to: 2, newText: "Z\uD83D" },
        }),
      );
      expect(res.error).toBe(false);
      const lines = spy.mock.calls.map((a) => a.map(String).join(" "));
      const stampLine = lines.find((l) => l.includes("Authorship stamp skipped"));
      expect(stampLine, "the skip must not be silent").toBeDefined();
      expect(stampLine).toContain("surrogate");
      expect(stampLine).toContain("[0, 2]");
    } finally {
      spy.mockRestore();
    }
    // The edit itself still landed — the log is about the overlay, not the write.
    expect(extractText(ydoc)).toBe("Z😀cd");
  });

  it("unit twin: store.anchorRange past the end is not ok", async () => {
    const ydoc = setupDoc("bounds-store", "Alpha beta gamma\nDelta");
    const len = extractText(ydoc).length;
    const store = getDocumentStore("bounds-store");
    expect(store).toBeDefined();
    expect(store?.anchorRange(off(0), off(len + 1), { kind: "comment" }).ok).toBe(false);
  });
});
