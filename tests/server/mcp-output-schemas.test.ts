/**
 * Output-schema / structuredContent coverage for the six data-returning tools
 * migrated to `registerTool` in #1080: tandem_status, tandem_getAnnotations,
 * tandem_getTextContent, tandem_checkInbox, tandem_listDocuments,
 * tandem_search.
 *
 * Each tool must:
 *   1. advertise an `outputSchema` in tools/list,
 *   2. emit `structuredContent` identical to the legacy text envelope's
 *      `data` payload (text stays the source of truth for Claude),
 *   3. emit a payload the declared schema describes EXACTLY — validated by
 *      parsing with zod strip-mode and asserting the parsed result deep-equals
 *      the emitted payload (any undeclared key would be stripped and fail the
 *      comparison; any missing/mistyped declared key fails the parse).
 *
 * Also covers:
 *   - error envelopes from outputSchema'd tools are marked `isError: true`
 *     (the SDK requires structuredContent on non-error results),
 *   - channel-less shape: `wasEmittedViaChannel` is always false here because
 *     this environment never calls `attachObservers`, so no event is ever
 *     pushed. That makes these tests a check on SHAPE only — they are NOT
 *     proof that a generic MCP client with no channel attached sees its items.
 *     Reading them that way is what let the inbox silently drop user comments
 *     for a whole server run: in production the observers ARE attached, and
 *     the ledger was written before the fan-out. The real coverage for that
 *     lives in tests/server/awareness-tools.test.ts, which drives the queue.
 *   - ADR-027: notes never appear in structured payloads; the schemas don't
 *     even admit `type: "note"`.
 */

import type { Client } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ZodRawShape, z } from "zod";
import type { DoctorReport } from "../../src/cli/doctor.js";
import { dismissPending } from "../../src/server/annotations/lifecycle.js";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { resetInbox } from "../../src/server/inbox/state.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import { registerDiagnosticsTools } from "../../src/server/mcp/diagnostics.js";
import { populateYDoc, registerDocumentTools } from "../../src/server/mcp/document.js";
import { getOpenDocs } from "../../src/server/mcp/document-service.js";
import { registerAwarenessTools } from "../../src/server/mcp/inbox-tools.js";
import { registerNavigationTools } from "../../src/server/mcp/navigation.js";
import {
  checkInboxOutputShape,
  checkInboxOwnershipShape,
  diagnosticsOutputShape,
  getAnnotationsOutputShape,
  getAnnotationsOwnershipShape,
  getTextContentOutputShape,
  listDocumentsOutputShape,
  listDocumentsOwnershipOutputShape,
  searchOutputShape,
  statusOutputShape,
  statusOwnershipShape,
} from "../../src/server/mcp/output-schemas.js";
import { ownershipOn } from "../../src/server/mcp/owned-op.js";
import { makeDiagnosticsHandler } from "../../src/server/mcp/routes/diagnostics.js";
import { shutdownSearchWorker } from "../../src/server/mcp/search-worker.js";
import { inboxOwnership } from "../../src/server/sessions/ownership.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import { CTRL_ROOM, Y_MAP_ANNOTATIONS, Y_MAP_CHAT } from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";
import type { Annotation, ChatMessage } from "../../src/shared/types.js";
import { toFlatOffset } from "../../src/shared/types.js";
import { setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch, registerTestCallerRecord } from "../helpers/ownership-caller.js";
import { createAnnotation, rangeOf } from "../helpers/ydoc-factory.js";

// #2358 scope PR: flag-on, a poll reads only what its record holds or may
// claim, so this suite's one caller is a registered record (see the helper).
registerTestCallerRecord();

let client: Client;
let close: (() => Promise<void>) | undefined;

/** Deterministic doctor report so diagnostics tests never touch real ports. */
const STUB_DOCTOR_REPORT: DoctorReport = {
  ok: true,
  crashed: false,
  failures: 0,
  warnings: 1,
  summary: "1 warning(s) — Tandem should work, but check the items above.",
  error: null,
  results: [
    {
      check: "health",
      status: "pass",
      message: "MCP HTTP /health responded",
      data: { port: 3479, hasSession: true },
    },
    {
      check: "user-mcp-config",
      status: "warn",
      message: "No active MCP session — Claude Code hasn't connected yet",
      fix: "Restart Claude and run /mcp",
    },
  ],
};

type ToolResult = {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/**
 * The output shape each tool was registered with: flag-on (the default
 * since the flip) `tandem_status` and `tandem_checkInbox` add their
 * optional ownership fields, which a registered test caller (#2358 scope PR)
 * now receives. Flag off these are exactly the dark shapes, so the strict
 * match below still proves a dark response carries no ownership key.
 */
const inboxShape = (): ZodRawShape =>
  inboxOwnership.responseField()
    ? { ...checkInboxOutputShape, ...checkInboxOwnershipShape }
    : checkInboxOutputShape;
const statusShape = (): ZodRawShape =>
  ownershipOn() ? { ...statusOutputShape, ...statusOwnershipShape } : statusOutputShape;
// #2358 PR 5c: flag on, both tools add their owner label (ownership design §5.7).
const annotationsShape = (): ZodRawShape =>
  ownershipOn()
    ? { ...getAnnotationsOutputShape, ...getAnnotationsOwnershipShape }
    : getAnnotationsOutputShape;
const listShape = (): ZodRawShape =>
  ownershipOn() ? listDocumentsOwnershipOutputShape : listDocumentsOutputShape;

function textEnvelope(result: ToolResult): { error: boolean; data?: unknown } {
  const textContent = result.content.find((c) => c.type === "text");
  return textContent?.text ? JSON.parse(textContent.text) : { error: true };
}

/**
 * Assert that `structuredContent` (a) exists, (b) equals the text envelope's
 * `data`, and (c) is described EXACTLY by `shape`: zod strip-mode parsing
 * removes undeclared keys at every nesting level, so `parsed ≡ emitted`
 * proves there are no undeclared fields, while a successful parse proves all
 * declared fields are present/typed correctly.
 */
function expectStructuredMatch(result: ToolResult, shape: ZodRawShape): Record<string, unknown> {
  expect(result.isError).toBeFalsy();
  const sc = result.structuredContent;
  expect(sc).toBeDefined();
  const envelope = textEnvelope(result);
  expect(envelope.error).toBe(false);
  expect(sc).toEqual(envelope.data);

  const parsed = z.object(shape).parse(sc);
  expect(parsed).toEqual(sc);
  return sc as Record<string, unknown>;
}

function setupDoc(id: string, text: string) {
  const ydoc = getOrCreateDocument(id);
  populateYDoc(ydoc, text);
  addDoc(id, { id, filePath: `/tmp/${id}.md`, format: "md", readOnly: false, source: "file" });
  setActiveDocId(id);
  return ydoc;
}

beforeEach(async () => {
  resetInbox();
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  setActiveDocId(null);
  ({ client, close } = await setupMcpServer(
    [
      registerDocumentTools,
      registerAnnotationTools,
      registerNavigationTools,
      registerAwarenessTools,
      (s) =>
        registerDiagnosticsTools(s, {
          version: "9.9.9-test",
          transport: "http",
          collect: async () => STUB_DOCTOR_REPORT,
        }),
    ],
    { dispatch: ownershipTestDispatch },
  ));
});

afterEach(async () => {
  await close?.();
  close = undefined;
});

// The `regex: true` cases below spawn the #1795 search worker. Hygiene: the
// forks pool would kill it anyway, but a bare `node` process (which is what the
// production server is) stays alive on the leaked MessagePort.
afterAll(() => shutdownSearchWorker());

describe("tools/list advertises outputSchema", () => {
  it("exactly the data-returning tools declare an outputSchema", async () => {
    const { tools } = await client.listTools();
    const withSchema = tools
      .filter((t) => t.outputSchema !== undefined)
      .map((t) => t.name)
      .sort();
    // Flag on or off: `tandem_switchDocument`'s owner label (#2358 PR 5c,
    // Bryan 2026-11-24) rides in its text result and declares no schema.
    expect(withSchema).toEqual([
      "tandem_checkInbox",
      "tandem_diagnostics",
      "tandem_getAnnotations",
      "tandem_getTextContent",
      "tandem_listDocuments",
      "tandem_search",
      "tandem_status",
    ]);
  });
});

describe("tandem_diagnostics structured output (#1174 gap #2)", () => {
  it("returns the filtered doctor report plus environment fields", async () => {
    const result = (await client.callTool({
      name: "tandem_diagnostics",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, diagnosticsOutputShape);
    expect(sc.ok).toBe(true);
    expect(sc.warnings).toBe(1);
    expect(sc.version).toBe("9.9.9-test");
    expect(sc.transport).toBe("http");
    expect(sc.platform).toBe(process.platform);
    const results = sc.results as Array<Record<string, unknown>>;
    expect(results.map((r) => r.check)).toEqual(["health", "user-mcp-config"]);
    // Per-check `data` bag (free-form record) survives schema validation.
    expect((results[0].data as Record<string, unknown>).port).toBe(3479);
  });

  it("drops the cwd-dependent checks (node-modules / mcp-json) from the report", async () => {
    // A fresh client whose collector includes cwd-dependent checks. Neither of
    // these can FAIL from an arbitrary cwd any more — `mcp-json` since #1404,
    // `node-modules` since its sibling fix — so this is noise-suppression, not
    // failure-suppression: a desktop/global install's cwd is someone else's
    // directory, and answers about it do not belong in the report at all.
    const { client: c, close: closeC } = await setupMcpServer(
      [
        (s) =>
          registerDiagnosticsTools(s, {
            version: "9.9.9-test",
            transport: "http",
            collect: async () => ({
              ok: false,
              crashed: false,
              failures: 1,
              warnings: 0,
              summary: "1 issue(s) found.",
              error: null,
              results: [
                { check: "node-modules", status: "fail", message: "deps missing" },
                { check: "mcp-json", status: "fail", message: "no .mcp.json" },
                { check: "health", status: "pass", message: "ok" },
              ],
            }),
          }),
      ],
      { dispatch: ownershipTestDispatch },
    );

    try {
      const result = (await c.callTool({
        name: "tandem_diagnostics",
        arguments: {},
      })) as ToolResult;
      const sc = expectStructuredMatch(result, diagnosticsOutputShape);
      const results = sc.results as Array<Record<string, unknown>>;
      expect(results.map((r) => r.check)).toEqual(["health"]);
      // Aggregates recomputed after filtering: the two dev-repo failures are gone.
      expect(sc.failures).toBe(0);
      expect(sc.ok).toBe(true);
    } finally {
      await closeC();
    }
  });
});

describe("tandem_status structured output", () => {
  it("read mode matches schema (no documents open — channel-less empty state)", async () => {
    const result = (await client.callTool({
      name: "tandem_status",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, statusShape());
    expect(sc.running).toBe(true);
    expect(sc.mode).toBe("tandem");
    expect(sc.activeDocument).toBeNull();
    expect(sc.openDocuments).toEqual([]);
    expect(sc.documentCount).toBe(0);
  });

  it("read mode matches schema with an open document", async () => {
    setupDoc("schema-status-doc", "# Title\nBody text here");
    const result = (await client.callTool({
      name: "tandem_status",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, statusShape());
    expect(sc.documentCount).toBe(1);
    expect((sc.activeDocument as { documentId: string }).documentId).toBe("schema-status-doc");
  });

  it("write mode matches schema and echoes status", async () => {
    setupDoc("schema-status-write", "# Title\nBody text here");
    const result = (await client.callTool({
      name: "tandem_status",
      arguments: { text: "Reviewing section 2" },
    })) as ToolResult;
    const sc = expectStructuredMatch(result, statusShape());
    expect(sc.status).toBe("Reviewing section 2");
  });

  it("write mode with no document returns a warning (graceful, not an error)", async () => {
    const result = (await client.callTool({
      name: "tandem_status",
      arguments: { text: "hello" },
    })) as ToolResult;
    const sc = expectStructuredMatch(result, statusShape());
    expect(sc.warning).toContain("No document open");
  });
});

describe("tandem_getTextContent structured output", () => {
  it("full-document read matches schema", async () => {
    setupDoc("schema-text-doc", "# Title\nFirst paragraph");
    const result = (await client.callTool({
      name: "tandem_getTextContent",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, getTextContentOutputShape);
    expect(sc.text).toContain("First paragraph");
    expect(sc.documentId).toBe("schema-text-doc");
  });

  it("section read matches schema", async () => {
    setupDoc("schema-text-section", "# Title\nIntro\n## Costs\nNumbers");
    const result = (await client.callTool({
      name: "tandem_getTextContent",
      arguments: { section: "Costs" },
    })) as ToolResult;
    const sc = expectStructuredMatch(result, getTextContentOutputShape);
    expect(sc.section).toBe("Costs");
    expect(sc.text).toContain("Numbers");
  });
});

describe("tandem_getAnnotations structured output", () => {
  it("matches schema with replies, and excludes notes (ADR-027)", async () => {
    const ydoc = setupDoc("schema-ann-doc", "# Title\nHello annotated world");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);

    // Claude comment with a suggestion + a reply thread
    const annId = createAnnotation(map, ydoc, "comment", rangeOf(8, 13, ydoc), "Tighten this", {
      suggestedText: "Hi",
      textSnapshot: "Hello",
    });
    const replyResult = (await client.callTool({
      name: "tandem_annotationReply",
      arguments: { annotationId: annId, text: "Done — see the new wording." },
    })) as ToolResult;
    expect(textEnvelope(replyResult).error).toBe(false);

    // Promoted Word-import comment — its importSource carries commentId
    // (round-trip identity), which the schema must declare or strict clients
    // strip it.
    const promotedImport: Annotation = {
      id: "import-promoted-1",
      author: "user",
      type: "comment",
      audience: "outbound",
      range: { from: toFlatOffset(8), to: toFlatOffset(13) },
      content: "From Word review",
      status: "pending",
      timestamp: Date.now(),
      importSource: { author: "Reviewer A", file: "draft.docx", commentId: "w-cmt-7" },
    };
    withInternal(ydoc, () => map.set(promotedImport.id, promotedImport));

    // User-private note — must never surface (ADR-027)
    const note: Annotation = {
      id: "note-private-1",
      author: "user",
      type: "note",
      audience: "private",
      range: { from: toFlatOffset(8), to: toFlatOffset(13) },
      content: "my private thought",
      status: "pending",
      timestamp: Date.now(),
    };
    withInternal(ydoc, () => map.set(note.id, note));

    const result = (await client.callTool({
      name: "tandem_getAnnotations",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, annotationsShape());

    expect(sc.count).toBe(2);
    expect(sc.notesExcluded).toBe(1);
    const anns = sc.annotations as Array<Record<string, unknown>>;
    expect(anns).toHaveLength(2);
    const claudeAnn = anns.find((a) => a.id === annId);
    expect(claudeAnn?.type).toBe("comment");
    expect(claudeAnn?.suggestedText).toBe("Hi");
    expect((claudeAnn?.replies as unknown[]).length).toBe(1);
    // commentId survives schema validation (expectStructuredMatch already
    // proved parsed ≡ emitted; this pins the field itself)
    const imported = anns.find((a) => a.id === "import-promoted-1");
    expect((imported?.importSource as Record<string, unknown>).commentId).toBe("w-cmt-7");
    // The serialized payload must never contain the note's content
    expect(JSON.stringify(sc)).not.toContain("my private thought");
    // directedAt is deprecated and stripped on read — never re-introduced
    expect(JSON.stringify(sc)).not.toContain("directedAt");
  });

  it("round-trips resolvedBy on a Claude-dismissed record (#1770)", () => {
    // `sanitizeAnnotation` is a strict allowlist and `annotationBaseShape`
    // DECLARES rather than tolerates: drop either half and the field silently
    // never reaches the wire, taking the `userResponses` exclusion with it.
    return (async () => {
      const ydoc = setupDoc("schema-resolvedby", "Hello world");
      const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
      const id = createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "withdraw me");
      expect(dismissPending(id, ydoc, map, () => {}).kind).toBe("ok");

      const result = (await client.callTool({
        name: "tandem_getAnnotations",
        arguments: {},
      })) as ToolResult;
      const sc = expectStructuredMatch(result, annotationsShape());
      const anns = sc.annotations as Array<Record<string, unknown>>;
      expect(anns.find((a) => a.id === id)?.resolvedBy).toBe("claude");
    })();
  });
});

describe("tandem_checkInbox structured output (no channel shim attached)", () => {
  it("returns a sensible empty state for channel-less clients", async () => {
    setupDoc("schema-inbox-empty", "# Title\nNothing new here");
    const result = (await client.callTool({
      name: "tandem_checkInbox",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, inboxShape());
    expect(sc.hasNew).toBe(false);
    expect(sc.summary).toBe("No new actions.");
    expect(sc.userActions).toEqual([]);
    expect(sc.userResponses).toEqual([]);
    expect(sc.chatMessages).toEqual([]);
    expect(sc.mode).toBe("tandem");
  });

  it("surfaces user comments, decisions, and chat via polling when no channel emitted them", async () => {
    const ydoc = setupDoc("schema-inbox-full", "# Title\nHello annotated world");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);

    // User comment (a user action Claude hasn't seen)
    const userComment: Annotation = {
      id: "user-comment-inbox-1",
      author: "user",
      type: "comment",
      audience: "outbound",
      range: { from: toFlatOffset(8), to: toFlatOffset(13) },
      content: "Please expand this",
      status: "pending",
      timestamp: Date.now(),
    };
    // Claude annotation the user accepted (a user response)
    const acceptedId = createAnnotation(map, ydoc, "comment", rangeOf(14, 23, ydoc), "Trim?", {});
    withInternal(ydoc, () => {
      map.set(userComment.id, userComment);
      const accepted = map.get(acceptedId) as Annotation;
      map.set(acceptedId, { ...accepted, status: "accepted" });
    });

    // Unread user chat message in CTRL_ROOM
    const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
    const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
    const msg: ChatMessage = {
      id: `chat-inbox-${Date.now()}`,
      author: "user",
      text: "How is the draft going?",
      timestamp: Date.now(),
      read: false,
    };
    withInternal(ctrlDoc, () => chatMap.set(msg.id, msg));

    const result = (await client.callTool({
      name: "tandem_checkInbox",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, inboxShape());

    expect(sc.hasNew).toBe(true);
    const actions = sc.userActions as Array<Record<string, unknown>>;
    expect(actions.map((a) => a.id)).toContain("user-comment-inbox-1");
    expect(actions[0].textSnippet).toBeDefined();
    const responses = sc.userResponses as Array<Record<string, unknown>>;
    expect(responses.map((a) => a.id)).toContain(acceptedId);
    const chats = sc.chatMessages as Array<Record<string, unknown>>;
    expect(chats.map((c) => c.id)).toContain(msg.id);
  });

  it("never surfaces notes in any inbox bucket (ADR-027)", async () => {
    const ydoc = setupDoc("schema-inbox-note", "# Title\nHello annotated world");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const note: Annotation = {
      id: "note-inbox-1",
      author: "user",
      type: "note",
      audience: "private",
      range: { from: toFlatOffset(8), to: toFlatOffset(13) },
      content: "secret note content",
      status: "pending",
      timestamp: Date.now(),
    };
    withInternal(ydoc, () => map.set(note.id, note));

    const result = (await client.callTool({
      name: "tandem_checkInbox",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, inboxShape());
    expect(JSON.stringify(sc)).not.toContain("secret note content");
    expect(sc.userActions).toEqual([]);
  });
});

describe("tandem_listDocuments structured output", () => {
  it("matches schema with multiple documents", async () => {
    setupDoc("schema-list-a", "# A\nFirst");
    setupDoc("schema-list-b", "# B\nSecond");
    const result = (await client.callTool({
      name: "tandem_listDocuments",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, listShape());
    expect(sc.count).toBe(2);
    expect(sc.activeDocumentId).toBe("schema-list-b");
    const docs = sc.documents as Array<Record<string, unknown>>;
    expect(docs.find((d) => d.id === "schema-list-b")?.isActive).toBe(true);
  });

  it("matches schema with no documents (activeDocumentId is null)", async () => {
    const result = (await client.callTool({
      name: "tandem_listDocuments",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, listShape());
    expect(sc.count).toBe(0);
    expect(sc.activeDocumentId).toBeNull();
  });
});

describe("tandem_search structured output", () => {
  it("matches schema with matches", async () => {
    setupDoc("schema-search-doc", "# Title\nalpha beta alpha gamma");
    const result = (await client.callTool({
      name: "tandem_search",
      arguments: { query: "alpha" },
    })) as ToolResult;
    const sc = expectStructuredMatch(result, searchOutputShape);
    expect(sc.count).toBe(2);
    expect((sc.matches as Array<{ text: string }>)[0].text).toBe("alpha");
  });

  it("matches schema with zero matches", async () => {
    setupDoc("schema-search-empty", "# Title\nalpha beta");
    const result = (await client.callTool({
      name: "tandem_search",
      arguments: { query: "zeta" },
    })) as ToolResult;
    const sc = expectStructuredMatch(result, searchOutputShape);
    expect(sc.count).toBe(0);
    expect(sc.matches).toEqual([]);
  });

  // #1795 — a cap is a PARTIAL result, not a FORMAT_ERROR. Asserted on BOTH
  // paths: the literal search still runs on the main thread and the regex one
  // goes to the worker, so they have to agree on the envelope.
  it("reports a capped LITERAL search as truncated, not as an error", async () => {
    setupDoc("schema-search-cap-literal", "a".repeat(10_001));
    const result = (await client.callTool({
      name: "tandem_search",
      arguments: { query: "a" },
    })) as ToolResult;
    const sc = expectStructuredMatch(result, searchOutputShape);
    expect(result.isError).toBeFalsy();
    expect(sc.truncated).toBe(true);
    expect(sc.reason).toBe("cap");
    expect(sc.count).toBe(10_000);
  }, 15_000);

  it("reports a capped REGEX search as truncated, not as an error", async () => {
    setupDoc("schema-search-cap-regex", "a".repeat(10_001));
    const result = (await client.callTool({
      name: "tandem_search",
      arguments: { query: "a", regex: true },
    })) as ToolResult;
    const sc = expectStructuredMatch(result, searchOutputShape);
    expect(result.isError).toBeFalsy();
    expect(sc.truncated).toBe(true);
    expect(sc.reason).toBe("cap");
    expect(sc.count).toBe(10_000);
  }, 15_000);
});

describe("error envelopes from outputSchema'd tools", () => {
  it("are marked isError and keep the legacy text envelope (no structuredContent)", async () => {
    // No document open → NO_DOCUMENT error from a tool with an outputSchema.
    const result = (await client.callTool({
      name: "tandem_getTextContent",
      arguments: {},
    })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const envelope = textEnvelope(result) as { error: boolean; code?: string };
    expect(envelope.error).toBe(true);
    expect(envelope.code).toBe("NO_DOCUMENT");
  });

  it("checkInbox with no document open returns schema-valid structured content", async () => {
    // It used to answer NO_DOCUMENT here, which hid chat sent with nothing
    // open. The no-document pass fills every field (activity nulls, empty
    // document buckets): the SDK validates `structuredContent` against the
    // outputSchema, so one `undefined` would fail the whole response.
    const result = (await client.callTool({
      name: "tandem_checkInbox",
      arguments: {},
    })) as ToolResult;
    const sc = expectStructuredMatch(result, inboxShape());
    expect(sc.summary).toMatch(/^No document is open\./);
  });
});

describe("diagnostics payload lockstep (route ↔ MCP tool ↔ zod shape)", () => {
  /**
   * The three diagnostics producers must agree on their field set, and the
   * failure mode is not cosmetic: `response.ts` emits several tool schemas with
   * `additionalProperties: false`, so a field present in the payload but absent
   * from `diagnosticsOutputShape` makes a spec-compliant client REJECT the call.
   *
   * `output-schemas.ts` states the lockstep requirement in a comment; this is
   * the test that enforces it.
   */
  it("declares every host field the HTTP route puts on the wire", async () => {
    const handler = makeDiagnosticsHandler({
      version: "0.0.0-test",
      transport: "http",
      wsPort: 1,
      mcpPort: 2,
      collect: async () => ({
        ok: true,
        crashed: false,
        failures: 0,
        warnings: 0,
        summary: "All checks passed. Tandem is ready.",
        error: null,
        results: [],
      }),
    }) as unknown as (req: unknown, res: unknown, next: unknown) => Promise<void>;

    let body: Record<string, unknown> = {};
    const res = {
      status() {
        return res;
      },
      json(payload: Record<string, unknown>) {
        body = payload;
      },
    };
    await handler({ socket: { remoteAddress: "127.0.0.1" } }, res, () => {});

    // The route NESTS the doctor report under `report`; the MCP tool spreads it
    // flat and the zod shape describes that flat form. Compare the host fields
    // only, which is the part the two payload shapes genuinely share.
    const doctorReportKeys = [
      "ok",
      "crashed",
      "failures",
      "warnings",
      "summary",
      "error",
      "results",
    ];
    const routeHostKeys = Object.keys(body)
      .filter((k) => k !== "report")
      .sort();
    const shapeHostKeys = Object.keys(diagnosticsOutputShape)
      .filter((k) => !doctorReportKeys.includes(k))
      .sort();

    expect(routeHostKeys).toEqual(shapeHostKeys);
  });

  it("emits the same host fields from the MCP tool as the route and the shape", async () => {
    // Without this half, the describe block's name is a lie: dropping
    // `...collectHostInfo()` from `mcp/diagnostics.ts` would leave the route and
    // the zod shape in perfect agreement, the test above green, and
    // `tandem_diagnostics` silently reporting no OS/CPU/memory at all.
    const result = (await client.callTool({
      name: "tandem_diagnostics",
      arguments: {},
    })) as ToolResult;
    const sc = result.structuredContent as Record<string, unknown>;

    const doctorReportKeys = [
      "ok",
      "crashed",
      "failures",
      "warnings",
      "summary",
      "error",
      "results",
    ];
    const toolHostKeys = Object.keys(sc)
      .filter((k) => !doctorReportKeys.includes(k))
      .sort();
    const shapeHostKeys = Object.keys(diagnosticsOutputShape)
      .filter((k) => !doctorReportKeys.includes(k))
      .sort();

    expect(toolHostKeys).toEqual(shapeHostKeys);
    // And the host block is actually populated, not merely declared.
    expect(sc.platform).toBe(process.platform);
    expect(sc.arch).toBe(process.arch);
  });
});
