/**
 * MCP tool handler integration test.
 *
 * Tests that tool handlers work end-to-end through the McpServer,
 * including Zod schema validation, withErrorBoundary wrapping, and
 * mcpSuccess/mcpError response formatting.
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { z } from "zod";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import {
  getDeliveryState,
  recordWakeForward,
  resetDeliveryStateForTests,
} from "../../src/server/events/delivery-state.js";
import {
  describeParseLimit,
  INLINE_PARSE_MAX_CHARS,
  RESTORE_PARSE_BUDGET_MS,
} from "../../src/server/file-io/md-parse.js";
import { registerAnnotationTools } from "../../src/server/mcp/annotations.js";
import {
  CHAT_ACK_DIRECTIVE,
  CHAT_REFUSED_DIRECTIVE,
  onTandemReply,
  REPLY_TO_UNMATCHED_WARNING,
  registerAwarenessTools,
  resetInbox,
} from "../../src/server/mcp/awareness.js";
import {
  getOrCreateXmlText,
  populateYDoc,
  registerDocumentTools,
} from "../../src/server/mcp/document.js";
import { extractMarkdown, extractText } from "../../src/server/mcp/document-model.js";
import { closeDocumentById, getOpenDocs } from "../../src/server/mcp/document-service.js";
import { YDocStore } from "../../src/server/mcp/document-store.js";
import { setGreetingReplyClassifier } from "../../src/server/mcp/greeting-reply.js";
import { registerNavigationTools } from "../../src/server/mcp/navigation.js";
import { checkInboxOutputShape } from "../../src/server/mcp/output-schemas.js";
import { shutdownSearchWorker } from "../../src/server/mcp/search-worker.js";
import {
  _resetModeProvenanceForTests,
  installModeProvenanceObserver,
} from "../../src/server/mode.js";
import { anchoredRange } from "../../src/server/positions.js";
import { beginStartupRestore, endStartupRestore } from "../../src/server/startup-notices.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  Y_MAP_ACTIVITY,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
  Y_MAP_AUTHORSHIP,
  Y_MAP_AWARENESS,
  Y_MAP_CHAT,
  Y_MAP_CLAUDE,
  Y_MAP_MODE,
  Y_MAP_SELECTION,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants.js";
import {
  CHAT_ACK_RULE,
  SUPERVISOR_ACK_CLAUSE,
  SUPERVISOR_INITIAL_PROMPT,
  SUPERVISOR_WAKE_PROMPT,
} from "../../src/shared/launcher/contract.js";
import { MCP_ORIGIN, withInternal } from "../../src/shared/origins.js";
import { selectionFingerprint } from "../../src/shared/selection-fingerprint.js";
import { SNAPSHOT_CAP } from "../../src/shared/snapshot.js";
import type { Annotation, ChatMessage } from "../../src/shared/types.js";
import { observeMainThread } from "../helpers/main-thread-witness.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch, registerTestCallerRecord } from "../helpers/ownership-caller.js";
import { off, range } from "../helpers/positions.js";
import { createAnnotation, rangeOf } from "../helpers/ydoc-factory.js";

// #2358 scope PR: flag-on, a poll reads only what its record holds or may
// claim, so this suite's one caller is a registered record (see the helper).
registerTestCallerRecord();

let client: Client;
let close: (() => Promise<void>) | undefined;
const sidecarTempFiles: string[] = [];

/** Still used by `rawErrorText` below, which reads the raw envelope text. */
type CallToolResponse = Awaited<ReturnType<Client["callTool"]>>;

function setupDoc(id: string, text: string) {
  const ydoc = getOrCreateDocument(id);
  populateYDoc(ydoc, text);
  addDoc(id, { id, filePath: `/tmp/${id}.md`, format: "md", readOnly: false, source: "file" });
  setActiveDocId(id);
  return ydoc;
}

/** A pending, Claude-facing user comment on `ydoc` (#2187 multi-document polls). */
function seedOpenComment(ydoc: Y.Doc, id: string, content: string) {
  withInternal(ydoc, () =>
    ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, {
      id,
      author: "user",
      type: "comment",
      audience: "outbound",
      range: { from: 0, to: 5 },
      content,
      status: "pending",
      timestamp: Date.now(),
      rev: 1,
    }),
  );
}

/** Register a doc at an explicit filePath (used for sidecar-export disk writes). */
function setupDocAtPath(id: string, text: string, filePath: string, source = "file") {
  const ydoc = getOrCreateDocument(id);
  populateYDoc(ydoc, text);
  addDoc(id, {
    id,
    filePath,
    format: "md",
    readOnly: false,
    source: source as "file" | "upload",
  });
  setActiveDocId(id);
  return ydoc;
}

beforeEach(async () => {
  resetInbox();
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  setActiveDocId(null);
  // Clear CTRL_ROOM mode so a Solo-hold test can't bleed into the next test.
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).delete(Y_MAP_MODE));
  ({ client, close } = await setupMcpServer(
    [
      registerDocumentTools,
      registerAnnotationTools,
      registerNavigationTools,
      registerAwarenessTools,
    ],
    { dispatch: ownershipTestDispatch },
  ));
});

// File-level, beside `afterAll` below. The describe-scoped `afterEach`s further
// down cover one describe each and none of them touches the client.
afterEach(async () => {
  await close?.();
  close = undefined;
});

// The `regex: true` cases spawn the #1795 search worker. Hygiene: the forks
// pool would kill it anyway, but a bare `node` process (which is what the
// production server is) stays alive on the leaked MessagePort.
afterAll(() => shutdownSearchWorker());

/** `noDocumentError()`'s text. It must not tell Claude to open a document unasked. */
const NO_DOCUMENT_MESSAGE =
  "No document is open. tandem_listDocuments lists open documents; open one with tandem_open only if the user asked for it.";

/**
 * Replace CTRL_ROOM's chat with one unread user message. Chat is not cleared
 * between tests, so a spec asserting the exact chat set clears it first.
 */
function seedUserChat(id: string, text: string) {
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  const chat = ctrl.getMap(Y_MAP_CHAT);
  const msg: ChatMessage = { id, author: "user", text, timestamp: Date.now(), read: false };
  withInternal(ctrl, () => {
    chat.clear();
    chat.set(id, msg);
  });
  return chat;
}

function setMode(mode: "solo" | "tandem") {
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, mode));
}

/** A fresh temp document path for a sidecar-writing export. */
function uniqueDocPath(prefix = "tandem-export"): string {
  return join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
}

// Every sidecar a spec registers is removed after it, whichever describe ran.
afterEach(async () => {
  for (const f of sidecarTempFiles.splice(0)) await fs.rm(f, { force: true });
});

/** The single paragraph's Y.XmlText. */
function paragraphText(ydoc: Y.Doc): Y.XmlText {
  return getOrCreateXmlText(ydoc.getXmlFragment("default").get(0) as Y.XmlElement);
}

/**
 * Delete and re-insert "world" (offsets 6–11): every anchor on it collapses
 * while its text still matches its snapshot — the spurious collapse #1764
 * reports as `degraded`.
 */
function collapseWorld(ydoc: Y.Doc): void {
  withInternal(ydoc, () => {
    const xt = paragraphText(ydoc);
    xt.delete(6, 5);
    xt.insert(6, "world");
  });
}

/** The reload shape: content replaced with identical text, so every relRange is dead (`repaired`). */
function rebuildIdentical(ydoc: Y.Doc): void {
  const text = extractText(ydoc);
  withInternal(ydoc, () => {
    const fragment = ydoc.getXmlFragment("default");
    fragment.delete(0, fragment.length);
    const el = new Y.XmlElement("paragraph");
    fragment.insert(0, [el]);
    el.insert(0, [new Y.XmlText(text)]);
  });
}

describe("MCP tool integration — document tools", () => {
  it("tandem_getTextContent returns text for open document", async () => {
    setupDoc("mcp-doc-1", "Hello world");

    const result = await client.callTool({ name: "tandem_getTextContent", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.text).toContain("Hello world");
  });

  it("tandem_getTextContent returns error when no document open", async () => {
    const result = await client.callTool({ name: "tandem_getTextContent", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("NO_DOCUMENT");
  });

  // Critical Rule #5: tandem_getTextContent must use extractText, not
  // extractMarkdown — the two produce different character offsets for the
  // same Y.Doc, and Claude's annotation ranges are anchored to extractText's.
  it("tandem_getTextContent matches extractText() (not extractMarkdown())", async () => {
    const ydoc = setupDoc(
      "mcp-doc-extract",
      "# Heading One\n\nBody paragraph\n## Heading Two\nMore body",
    );

    const result = await client.callTool({ name: "tandem_getTextContent", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.text).toBe(extractText(ydoc));
    expect(parsed.data.text).toContain("# Heading One");
    expect(parsed.data.text).toContain("## Heading Two");
    expect(parsed.data.text).not.toBe(extractMarkdown(ydoc));
  });

  it("tandem_getOutline returns headings", async () => {
    setupDoc("mcp-doc-2", "# Title\n## Section\nContent");

    const result = await client.callTool({ name: "tandem_getOutline", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.outline).toHaveLength(2);
    expect(parsed.data.outline[0].text).toBe("Title");
  });

  it("tandem_status reports running and open documents", async () => {
    setupDoc("mcp-doc-3", "Content");

    const result = await client.callTool({ name: "tandem_status", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.running).toBe(true);
    expect(parsed.data.documentCount).toBe(1);
  });

  // #1733: the field must survive the SDK's hard validation of structured
  // output, which is what this round-trip pins — the union has four arms and the
  // schema has to admit each.
  it("tandem_status and tandem_checkInbox carry modeProvenance", async () => {
    setupDoc("mcp-doc-provenance", "Content");
    _resetModeProvenanceForTests();

    const before = parseResult(await client.callTool({ name: "tandem_status", arguments: {} }));
    expect(before.data.modeProvenance).toBeNull();
    const inboxBefore = parseResult(
      await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
    );
    expect(inboxBefore.data.modeProvenance).toBeNull();

    const ctrl = getOrCreateDocument(CTRL_ROOM);
    const cleanup = installModeProvenanceObserver(ctrl);
    try {
      const scratch = new Y.Doc();
      Y.applyUpdate(scratch, Y.encodeStateAsUpdate(ctrl));
      const sv = Y.encodeStateVector(scratch);
      scratch.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, "tandem");
      Y.applyUpdate(ctrl, Y.encodeStateAsUpdate(scratch, sv), { socketId: "abcdef0123456789" });

      const status = parseResult(await client.callTool({ name: "tandem_status", arguments: {} }));
      expect(status.data.modeProvenance).toMatchObject({
        source: "client",
        connection: "abcdef01",
        value: "tandem",
      });
      const inbox = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );
      expect(inbox.data.modeProvenance).toMatchObject({ source: "client", value: "tandem" });
    } finally {
      cleanup();
      _resetModeProvenanceForTests();
    }
  });
});

// #1796: tandem_convertToMarkdown's handler catch mapped every FILE_NOT_FOUND
// (both "no document" and "missing output directory") onto noDocumentError(),
// and flattened INVALID_PATH/EMPTY_CONVERSION/OPEN_FAILED to FORMAT_ERROR.
// These pin the fixed 1:1 code mapping, and the over-fold negatives below
// pin that UNSUPPORTED_FORMAT and upload INVALID_PATH did NOT get swept onto
// NO_DOCUMENT by too-broad a fix.
describe("MCP tool integration — tandem_convertToMarkdown error mapping (#1796)", () => {
  const convertTempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of convertTempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  /** Register a .docx doc at an explicit filePath (the docx twin of setupDocAtPath). */
  function setupDocxDoc(id: string, filePath: string, source: "file" | "upload" = "file") {
    const ydoc = getOrCreateDocument(id);
    populateYDoc(ydoc, "Hello world");
    addDoc(id, { id, filePath, format: "docx", readOnly: false, source });
    setActiveDocId(id);
  }

  it("missing outputPath directory: code FILE_NOT_FOUND, message names the directory, not the NO_DOCUMENT text", async () => {
    const base = await fs.mkdtemp(join(tmpdir(), "tandem-convert-"));
    convertTempDirs.push(base);
    setupDocxDoc("convert-missing-dir", join(base, "convert-missing-dir.docx"));
    const missingDir = join(base, "does-not-exist");

    const result = await client.callTool({
      name: "tandem_convertToMarkdown",
      arguments: { outputPath: missingDir },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("FILE_NOT_FOUND");
    expect(parsed.message).toContain(missingDir);
    expect(parsed.message).not.toContain("No document is open");
  });

  it("no document open: the shared noDocumentError() text", async () => {
    const result = await client.callTool({ name: "tandem_convertToMarkdown", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("NO_DOCUMENT");
    expect(parsed.message).toBe(NO_DOCUMENT_MESSAGE);
  });

  it("documentId naming a closed document: code NO_DOCUMENT, message names the id itself", async () => {
    const result = await client.callTool({
      name: "tandem_convertToMarkdown",
      arguments: { documentId: "not-open-anywhere" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("NO_DOCUMENT");
    // Tightened from a bare `toContain("documentId")`: that passed against the
    // fixed generic sentence ("...or documentId names a document that is not
    // open"), which never echoes the id that was actually looked up. Require
    // the id itself, the way tandem_switchDocument's equivalent message does.
    expect(parsed.message).toContain("not-open-anywhere");
    expect(parsed.message).not.toContain("or documentId names");
  });

  // Pins the `??` (not `||`) reason in getCurrentDoc: a defined-but-empty
  // documentId must NOT fall back to the active document.
  it('documentId: "" does not fall back to the active document', async () => {
    setupDoc("convert-active-fallback-check", "some content");

    const result = await client.callTool({
      name: "tandem_convertToMarkdown",
      arguments: { documentId: "" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("NO_DOCUMENT");
    // The MESSAGE half, which the code assertion above cannot see. A
    // `safeDocId !== undefined` branch treats "" as a NAMED id and emits
    // `"Document  is not open."` — a sentence with a hole in it and a double
    // space, naming an id `getCurrentDoc` never looked up (it returns null
    // from `if (!id)` before touching the open-document map). "" belongs on
    // the shared no-document text.
    expect(parsed.message).toBe(NO_DOCUMENT_MESSAGE);
    expect(parsed.message, "a hole where the id should be").not.toMatch(/ {2}/);
  });

  it("a .md document open: FORMAT_ERROR, not the NO_DOCUMENT text (over-fold negative)", async () => {
    setupDoc("convert-md-doc", "Just markdown");

    const result = await client.callTool({ name: "tandem_convertToMarkdown", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("FORMAT_ERROR");
    expect(parsed.message).toContain("Only .docx");
    expect(parsed.message).not.toContain("No document is open");
  });

  it("an uploaded .docx: INVALID_PATH (over-fold negative)", async () => {
    setupDocxDoc("convert-upload-docx", "upload://convert-upload-docx.docx", "upload");

    const result = await client.callTool({ name: "tandem_convertToMarkdown", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("INVALID_PATH");
    expect(parsed.message).toContain("Uploaded");
  });

  it("outputPath naming an existing file: INVALID_PATH (over-fold negative)", async () => {
    const base = await fs.mkdtemp(join(tmpdir(), "tandem-convert-"));
    convertTempDirs.push(base);
    setupDocxDoc("convert-existing-file", join(base, "convert-existing-file.docx"));
    const decoy = join(base, "decoy.md");
    await fs.writeFile(decoy, "x");

    const result = await client.callTool({
      name: "tandem_convertToMarkdown",
      arguments: { outputPath: decoy },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("INVALID_PATH");
  });

  // The ENOTDIR/ELOOP/EACCES real-fs cases for convert.ts's realpath errno
  // classification live in export-path-canonicalization.test.ts, POSIX-gated
  // (`fs.realpath` reports plain ENOENT rather than ENOTDIR for a
  // non-directory path component on Windows, so a Windows real-fs case here
  // would assert a code the platform cannot produce).

  // Real-fs case for the CONFLICT arm and its now-correct budget: this pins
  // that MAX_ATTEMPTS candidates are actually exhausted (findAvailablePath's
  // loop bound was off by one from its own error message before this PR).
  it("findAvailablePath exhausted: CONFLICT, not the default NO_DOCUMENT/INTERNAL fold", async () => {
    const base = await fs.mkdtemp(join(tmpdir(), "tandem-convert-"));
    convertTempDirs.push(base);
    const docPath = join(base, "convert-conflict.docx");
    setupDocxDoc("convert-conflict", docPath);
    // Pre-create base + every numbered candidate findAvailablePath will try
    // (1000 total, matching MAX_ATTEMPTS), so it exhausts its budget.
    // Batched rather than one Promise.all(1000) (risks EMFILE) or a
    // sequential loop (timed out well past 60s on this box).
    const names = [
      "convert-conflict.md",
      ...Array.from({ length: 999 }, (_, i) => `convert-conflict-${i + 1}.md`),
    ];
    const BATCH = 50;
    for (let i = 0; i < names.length; i += BATCH) {
      await Promise.all(
        names.slice(i, i + BATCH).map((name) => fs.writeFile(join(base, name), "x")),
      );
    }

    const result = await client.callTool({ name: "tandem_convertToMarkdown", arguments: {} });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("CONFLICT");
  }, 120_000);
});

describe("MCP tool integration — annotation tools", () => {
  it("tandem_comment creates an annotation", async () => {
    setupDoc("mcp-ann-1", "Hello world test content");

    const result = await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 5, text: "Nice intro" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.annotationId).toMatch(/^ann_/);
  });

  it("tandem_comment still honours textSnapshot after the store took over anchoring", async () => {
    // **The sibling argument to the one the heading spec below protects.**
    // `YDocStore.anchorRange(from, to, textSnapshot)` forwards three values to
    // `anchoredRange`; review pointed out that dropping the third —
    // `anchoredRange(this.#ydoc, from, to, undefined, {...})` — leaves every
    // suite green. `annotation-tools.test.ts`'s staleness spec calls
    // `verifyAndResolveRange` directly and never reaches this tool, and the
    // other `textSnapshot` assertion here is on `captureSnapshot`'s OUTPUT
    // record rather than on the drift-check input.
    //
    // Offsets name "Hello"; the snapshot names "world", which exists later in
    // the document. With the snapshot forwarded that is a RANGE_MOVED; without
    // it the call simply succeeds on the wrong span.
    setupDoc("mcp-ann-snapshot", "Hello world");

    const moved = parseResult(
      await client.callTool({
        name: "tandem_comment",
        arguments: { from: 0, to: 5, text: "on the wrong span", textSnapshot: "world" },
      }),
    );
    expect(moved.error).toBe(true);
    expect(moved.code).toBe("RANGE_MOVED");

    // The control: same tool, same document, a snapshot that MATCHES its
    // offsets must succeed — otherwise the assertion above is satisfied by a
    // tool that rejects every snapshot it is given.
    const ok = parseResult(
      await client.callTool({
        name: "tandem_comment",
        arguments: { from: 0, to: 5, text: "on Hello", textSnapshot: "Hello" },
      }),
    );
    expect(ok.error).toBe(false);
    expect(ok.data.annotationId).toMatch(/^ann_/);
  });

  it("tandem_comment accepts a transcribed snapshot over an NBSP span and stores the real bytes (#1622)", async () => {
    // The end of the self-contradiction the issue describes: the SAME call
    // succeeded with `textSnapshot` omitted and then persisted the NBSP-bearing
    // string as the annotation's snapshot — so the stored value differed from
    // the rejected one by one invisible codepoint.
    //
    // A caller reading `tandem_getTextContent` cannot see the U+00A0, so it
    // sends back an ordinary space. That is now a match, and what gets STORED is
    // still `captureSnapshot`'s own slice of the document.
    const NBSP = "\u00A0";
    const body = `We categorized emails,${NBSP}Teams chats, and meeting transcripts.`;
    const ydoc = setupDoc("mcp-ann-nbsp", body);
    const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);

    const span = `categorized emails,${NBSP}Teams chats`;
    const from = body.indexOf(span);
    const to = from + span.length;

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_comment",
        arguments: {
          from,
          to,
          text: "on the sources",
          // The transcription: an ordinary space where the document has NBSP.
          textSnapshot: span.replace(NBSP, " "),
        },
      }),
    );
    expect(parsed.error).toBe(false);

    const stored = map.get(parsed.data.annotationId);
    expect(stored?.textSnapshot).toBe(span);
    expect(stored?.textSnapshot).toContain(NBSP);
  });

  it("tandem_comment refuses a range overlapping a heading prefix (Critical Rule 6)", async () => {
    // **Nothing pinned this at the handler level until ADR-035 Unit 8j-2.** The
    // only `INVALID_RANGE` assertions in the suite were in `positions.test.ts`,
    // against `validateRange` directly, with `rejectHeadingOverlap` passed by
    // the spec itself — so they measure the flag's implementation, never that a
    // caller supplies it. `document-edit.test.ts`'s "heading prefix rejection"
    // is a hand-copied mirror of `applyEdit` that its own comment admits must
    // be kept in sync, and it reaches neither `anchoredRange` nor this tool.
    //
    // That gap is why `YDocStore.anchorRange` hardcodes the flag instead of
    // taking it as a parameter: a boolean argument is the shape a later edit
    // drops with no type error and no red. This spec is the thing that would
    // have gone red, and it drives the REGISTERED tool rather than a helper.
    //
    // Flat offsets include heading markup (see the coordinate systems in
    // `positions.ts`), so `0..6` starts inside `## ` and ends inside the text.
    setupDoc("mcp-ann-heading", "## Title\n\nBody text here");

    const result = await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 6, text: "on the heading" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("INVALID_RANGE");

    // **Byte-identical to today, and that is the point (#1766).** The annotation
    // tools answer through `rangeFailureToError` (`mcp/annotations.ts`) and keep
    // the ENDPOINT-only rule, so its message must not pick up `tandem_edit`'s
    // new "split the edit at the heading boundary" advice — splitting is not
    // something a comment author can do, and a comment spanning a section is
    // legal. This assertion is what fails if the #1766 message edit is applied
    // to the shared helper instead of to `tandem_edit`'s own inline `mcpError`.
    expect(parsed.message).toBe(
      'Range overlaps with heading markup (e.g., "## "). Target the text content only.',
    );

    // **The control, and it is what makes the assertion above mean anything.**
    // `INVALID_RANGE` has several producers, so a refusal alone does not show
    // the HEADING branch fired — a wrong document, an unresolvable offset or an
    // inverted range would read identically. Same document, same tool, a range
    // that clears the prefix: it must succeed. Without this line the spec stays
    // green against a fixture that could never have been accepted at all.
    const ok = await client.callTool({
      name: "tandem_comment",
      arguments: { from: 10, to: 14, text: "on the body" },
    });
    const okParsed = parseResult(ok);
    expect(okParsed.error).toBe(false);
    expect(okParsed.data.annotationId).toMatch(/^ann_/);
  });

  it("a plain tandem_comment still spans a heading — the #1766 interior scan is not on its arm", async () => {
    // **The sibling of the spec above, and the only thing in the suite that
    // would notice a fix that ORed the interior scan into `rejectHeadingOverlap`
    // itself.** `YDocStore.anchorRange` sets that flag only for the
    // "suggestion" purpose, so widening it to a plain `tandem_comment` would refuse a
    // comment about a whole section and answer "target the text content only" —
    // advice with no followable form when the target IS two blocks and the
    // heading between them.
    //
    // Offsets: "Intro para" is [0, 10), the heading block starts at 11 with its
    // `"## "` prefix at [11, 14), and "Body text here" starts at 22. [0, 25)
    // therefore steps straight over the prefix while both ENDPOINTS clear it —
    // exactly the shape `tandem_edit` now refuses.
    const ydoc = setupDoc("mcp-ann-span-heading", "Intro para\n## Section\nBody text here");

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_comment",
        arguments: { from: 0, to: 25, text: "on the whole section" },
      }),
    );
    expect(parsed.error).toBe(false);
    expect(parsed.data.annotationId).toMatch(/^ann_/);

    // Stored on the span it was asked for, not silently clamped off the heading.
    const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
    expect(map.get(parsed.data.annotationId)?.range).toEqual({ from: 0, to: 25 });
  });

  it("tandem_comment WITH suggestedText refuses the same span — a suggestion rewrites it", async () => {
    // **The other half of the spec above, and the hole #1766 left open.** #1766
    // read `rejectHeadingInterior` as `tandem_edit`'s alone because "annotation
    // creation writes no text". True of the immediate call, false of the
    // eventual effect: `suggestedText` is a rewrite DEFERRED to Accept, and both
    // consumers replace the stored flat span verbatim — `useAnnotationReview`'s
    // `deleteRange({from, to})` + insert, and `docx-apply`'s
    // `flatText.slice(from, to)` replacement. `snapshotContradicts` cannot stop
    // it: the snapshot was captured over that exact span and still matches.
    //
    // So before this fix `tandem_edit(0, 25, "X")` was refused while
    // `tandem_comment(0, 25, { suggestedText: "X" })` plus one click in the
    // editor reached the same heading deletion.
    //
    // The fixture and offsets are the sibling spec's, deliberately: the ONLY
    // difference between the two calls is `suggestedText`, so this cannot pass
    // for any reason other than the arm it is testing.
    const ydoc = setupDoc("mcp-ann-span-heading-suggest", "Intro para\n## Section\nBody text here");

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_comment",
        arguments: {
          from: 0,
          to: 25,
          text: "rewrite the whole section",
          suggestedText: "Replacement",
        },
      }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("INVALID_RANGE");
    expect(parsed.message).toBe(
      'Range overlaps with heading markup (e.g., "## "). Target the text content only.',
    );

    // Nothing was stored — a refusal that still created the annotation would be
    // the same bug wearing an error message.
    expect(ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS).size).toBe(0);

    // **The control.** The same suggestion inside one block must still be
    // accepted, or this spec would be green against a build in which
    // `suggestedText` is refused outright.
    const ok = parseResult(
      await client.callTool({
        name: "tandem_comment",
        arguments: { from: 22, to: 26, text: "tighten", suggestedText: "Text" },
      }),
    );
    expect(ok.error).toBe(false);
    expect(ok.data.annotationId).toMatch(/^ann_/);
  });

  it("tandem_comment records textSnapshotTruncated when the range exceeds the cap (#1486)", async () => {
    // The call site, not the helper. `captureSnapshot` returns `{text, truncated}`
    // and the handler has to spread the second half onto the annotation — a
    // one-line deletion there reverts the entire fix while every unit test of
    // `captureSnapshot` and `isSnapshotTruncated` stays green, because neither
    // of them can see whether the flag reaches the stored record.
    const body = Array.from(
      { length: 30 },
      (_, i) => `clause ${i} with wording that does not repeat.`,
    ).join(" ");
    const ydoc = setupDoc("mcp-ann-trunc", body);
    const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);

    const result = await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: body.length, text: "on the whole thing" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);

    const stored = map.get(parsed.data.annotationId);
    expect(stored?.textSnapshot).toHaveLength(SNAPSHOT_CAP);
    expect(stored?.textSnapshotTruncated).toBe(true);
    // And the marker is out of band: the three characters that used to be
    // written into the user's document on undo are gone from the text itself.
    expect(stored?.textSnapshot?.endsWith("...")).toBe(false);
  });

  it("tandem_comment leaves the flag off a short range (#1486)", async () => {
    // The positive control. A handler that set the flag unconditionally would
    // satisfy the test above and refuse every undo in the product.
    const ydoc = setupDoc("mcp-ann-short", "Hello world test content");
    const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);

    const result = await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 11, text: "on the greeting" },
    });
    const stored = map.get(parseResult(result).data.annotationId);
    expect(stored?.textSnapshot).toBe("Hello world");
    expect(stored?.textSnapshotTruncated).toBeUndefined();
  });

  it("tandem_comment rejects invalid arguments (missing required field)", async () => {
    const ydoc = setupDoc("mcp-ann-2", "Hello world");
    const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);

    // Missing 'text'. The SDK does not throw on a schema failure — it returns an
    // error envelope — so the old try/empty-catch body was green whether the tool
    // rejected the call or accepted it.
    const result = (await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 5 },
    })) as { isError?: boolean; content: { type: string; text: string }[] };

    expect(result.isError).toBe(true);
    // Loose on the SDK's prefix only: matching Zod's wording pins a dependency's
    // prose, and matching `/text/` is satisfied by the envelope's own `type: "text"`.
    expect(result.content[0].text).toMatch(/^Input validation error/);
    // And the other half — a rejection that still wrote is not a rejection.
    expect(map.size).toBe(0);
  });

  it("tandem_comment ignores an extra directedAt and creates the comment", async () => {
    // The `directedAt` parameter was removed. A client still sending it must
    // not be refused: the input schema is a plain (strip-unknown) zod object,
    // so the stale key is dropped before the handler runs. Switching the
    // schema to `.strict()` would turn this into a protocol error, and this
    // test is what notices.
    const ydoc = setupDoc("mcp-ann-da", "Hello world test content");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);

    const result = await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 5, text: "Nice intro", directedAt: "claude" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.annotationId).toMatch(/^ann_/);
    expect(map.size).toBe(1);
    const stored = map.get(parsed.data.annotationId) as Record<string, unknown>;
    expect(stored).not.toHaveProperty("directedAt");
  });

  it("tandem_getAnnotations returns created annotations", async () => {
    setupDoc("mcp-ann-4", "Hello world test");

    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 5, text: "Note 1" },
    });
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 6, to: 11, text: "Note 2" },
    });

    const result = await client.callTool({
      name: "tandem_getAnnotations",
      arguments: {},
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.count).toBe(2);
  });

  it("tandem_getAnnotations hides the user's own comment in Solo, keeps Claude's, releases on flip (WS-A2)", async () => {
    const ydoc = setupDoc("mcp-ann-solo", "Hello world test content");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);

    // Claude comment via MCP tool (author "claude" — must stay visible in Solo).
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 5, text: "Claude comment" },
    });
    // User comment seeded directly (browser-origin analog) — must be hidden in Solo.
    const userComment: Annotation = {
      id: "ann_user_solo",
      author: "user",
      type: "comment",
      range: range(6, 11),
      content: "my private WIP comment",
      status: "pending",
      timestamp: Date.now(),
      rev: 1,
    };
    ydoc.transact(() => map.set(userComment.id, userComment), MCP_ORIGIN);

    setMode("solo");
    const soloResult = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    expect(soloResult.error).toBe(false);
    const soloIds = soloResult.data.annotations.map((a: Annotation) => a.id);
    expect(soloIds).not.toContain("ann_user_solo"); // held
    expect(soloResult.data.annotations.some((a: Annotation) => a.author === "claude")).toBe(true);

    // Flip to Tandem — the held user comment is now visible (pull-driven release).
    setMode("tandem");
    const tandemResult = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    const tandemIds = tandemResult.data.annotations.map((a: Annotation) => a.id);
    expect(tandemIds).toContain("ann_user_solo");
  });

  it("tandem_getAnnotations fails closed after a restart mid-Solo — keeps held markers hidden (WS-A2 Phase 8)", async () => {
    // Restart mid-Solo loses the in-memory mode; the CTRL_ROOM mode key is absent
    // (beforeEach cleared it), so readModeState() is "indeterminate". The ONLY
    // thing keeping a Solo comment hidden across that restart is the PERSISTED
    // heldInSolo marker — hideFromAI(indeterminate) hides exactly the marked
    // records. A held comment must stay hidden; an ordinary (unmarked) user
    // comment must NOT be over-hidden.
    const ydoc = setupDoc("mcp-ann-restart", "Hello world test content");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);

    const held: Annotation = {
      id: "ann_held_restart",
      author: "user",
      type: "comment",
      range: range(0, 5),
      content: "held across restart",
      status: "pending",
      timestamp: Date.now(),
      rev: 1,
      heldInSolo: true,
    };
    const ordinary: Annotation = {
      id: "ann_ordinary_restart",
      author: "user",
      type: "comment",
      range: range(6, 11),
      content: "ordinary comment",
      status: "pending",
      timestamp: Date.now(),
      rev: 1,
    };
    ydoc.transact(() => {
      map.set(held.id, held);
      map.set(ordinary.id, ordinary);
    }, MCP_ORIGIN);

    // No setMode call → mode key absent → indeterminate (the restart state).
    const result = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    expect(result.error).toBe(false);
    const ids = result.data.annotations.map((a: Annotation) => a.id);
    expect(ids).not.toContain("ann_held_restart"); // fail-closed: stays hidden
    expect(ids).toContain("ann_ordinary_restart"); // unmarked → not over-hidden
  });

  it("tandem_getAnnotations excludes notes by default and reports notesExcluded", async () => {
    const ydoc = setupDoc("mcp-ann-notes-1", "Hello world test content");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);

    // Seed a comment via MCP tool
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 5, text: "A comment" },
    });

    // Seed a note directly into Y.Map (notes are not creatable via MCP tools)
    const note: Annotation = {
      id: "ann_test_note_1",
      author: "user",
      type: "note",
      range: range(6, 11),
      content: "A private note",
      status: "pending",
      timestamp: Date.now(),
      rev: 1,
    };
    ydoc.transact(() => map.set(note.id, note), MCP_ORIGIN);

    const result = await client.callTool({
      name: "tandem_getAnnotations",
      arguments: {},
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    // Only the comment is returned; the note is excluded
    expect(parsed.data.count).toBe(1);
    expect(parsed.data.annotations[0].type).toBe("comment");
    expect(parsed.data.notesExcluded).toBe(1);
  });

  it("tandem_getAnnotations rejects type: note (ADR-027 privacy)", async () => {
    setupDoc("mcp-ann-notes-2", "Hello world test content");
    const result = await client.callTool({
      name: "tandem_getAnnotations",
      arguments: { type: "note" },
    });
    // `isError` alone is any failure (a missing document, a thrown handler).
    // The refusal is the input schema's, on the
    // `type` argument, before the handler can read a note.
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    // Loose on the SDK's prefix and the argument's name, never Zod's wording,
    // which can change shape (one line or many) on an upgrade.
    expect(text).toMatch(/^Input validation error/);
    expect(text).toMatch(/\btype\b/);
  });

  it("tandem_getAnnotations surfaces imported Word comments by default (#482)", async () => {
    const ydoc = setupDoc("mcp-ann-imports-1", "Hello world test content");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);

    // Seed a Claude comment via MCP tool
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 5, text: "Claude comment" },
    });

    // Seed two imported Word comments — post-#482 these are author=import,
    // type=comment (Claude-visible like any other comment).
    //
    // `audience: "outbound"` is explicit since #1619, and it is not decoration:
    // `sanitizeAnnotation` derives `private` for an `author: "import"` record
    // with no stored audience (W8/#756 — an untriaged Word comment is a private
    // note until the user promotes it), and every Claude-facing read now honours
    // that field as the channel always has. The PROMOTED shape carries
    // `outbound`, which is the record this spec is about.
    const imported1: Annotation = {
      id: "imp_1",
      author: "import",
      type: "comment",
      audience: "outbound",
      range: range(6, 11),
      content: "[Reviewer] Reword this",
      status: "pending",
      timestamp: Date.now(),
      rev: 1,
    };
    const imported2: Annotation = {
      id: "imp_2",
      author: "import",
      type: "comment",
      audience: "outbound",
      range: range(12, 16),
      content: "[Reviewer] Check fact",
      status: "pending",
      timestamp: Date.now(),
      rev: 1,
    };
    ydoc.transact(() => {
      map.set(imported1.id, imported1);
      map.set(imported2.id, imported2);
    }, MCP_ORIGIN);

    // Default call: imports surface alongside the Claude comment. No
    // importsExcluded field — the opt-in plumbing was removed in #482.
    const defaultResult = await client.callTool({
      name: "tandem_getAnnotations",
      arguments: {},
    });
    const defaultParsed = parseResult(defaultResult);
    expect(defaultParsed.data.count).toBe(3);
    expect(defaultParsed.data.importsExcluded).toBeUndefined();
    const authors = defaultParsed.data.annotations.map((a: Annotation) => a.author).sort();
    expect(authors).toEqual(["claude", "import", "import"]);
    const importedIds = defaultParsed.data.annotations
      .filter((a: Annotation) => a.author === "import")
      .map((a: Annotation) => a.id)
      .sort();
    expect(importedIds).toEqual(["imp_1", "imp_2"]);

    // Author filter still scopes to imports for users who want only those.
    const filteredResult = await client.callTool({
      name: "tandem_getAnnotations",
      arguments: { author: "import" },
    });
    const filteredParsed = parseResult(filteredResult);
    expect(filteredParsed.data.count).toBe(2);
    expect(filteredParsed.data.annotations.every((a: Annotation) => a.author === "import")).toBe(
      true,
    );
  });
});

describe("MCP tool integration — author authority (#1770)", () => {
  /**
   * The MCP surface is where the refusal has to land: `lifecycle`'s guard is
   * pinned separately, but a switch arm that never mapped `not-owned` onto a
   * code would return an unhandled-result `undefined` through the SDK and read
   * as a transport fault rather than a refusal.
   */
  function seedUserComment(docId: string, id: string, author = "user"): void {
    const ydoc = setupDoc(docId, "Hello world test content");
    withInternal(ydoc, () => {
      ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, {
        id,
        author,
        type: "comment",
        audience: "outbound",
        range: { from: 0, to: 5 },
        content: "the user's own comment",
        status: "pending",
        timestamp: 1,
        rev: 1,
      });
    });
  }

  it("tandem_editAnnotation refuses a user-authored annotation with NOT_OWNED", async () => {
    seedUserComment("mcp-owner-edit", "u_edit");

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_editAnnotation",
        arguments: { id: "u_edit", content: "let me reword yours" },
      }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("NOT_OWNED");
    // The record is untouched — a refusal that still wrote would be worse than
    // no guard, and `error: true` alone cannot see that.
    const stored = getOrCreateDocument("mcp-owner-edit").getMap(Y_MAP_ANNOTATIONS).get("u_edit") as
      | Annotation
      | undefined;
    expect(stored?.content).toBe("the user's own comment");
  });

  // An imported comment: refused in both jobs. A USER's shared comment takes
  // Claude's reply once ownership is on (#2360, ships dark), so that case is
  // `ownership-thread-replies.test.ts`', both ways.
  it("tandem_annotationReply refuses an imported annotation with NOT_OWNED", async () => {
    seedUserComment("mcp-owner-reply", "u_reply", "import");

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_annotationReply",
        arguments: { annotationId: "u_reply", text: "answering inside your thread" },
      }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("NOT_OWNED");
  });

  it("tandem_resolveAnnotation refuses accept on Claude's own record", async () => {
    // Accept is the USER's decision. Claude may only withdraw.
    const ydoc = setupDoc("mcp-owner-accept", "Hello world test content");
    const id = createAnnotation(
      ydoc.getMap(Y_MAP_ANNOTATIONS),
      ydoc,
      "comment",
      rangeOf(0, 5, ydoc),
      "mine",
    );

    const accepted = parseResult(
      await client.callTool({
        name: "tandem_resolveAnnotation",
        arguments: { id, action: "accept" },
      }),
    );
    expect(accepted.error).toBe(true);
    expect(accepted.code).toBe("ACCEPT_REFUSED");

    // The control: the same id, dismissed, succeeds and is stamped.
    const dismissed = parseResult(
      await client.callTool({
        name: "tandem_resolveAnnotation",
        arguments: { id, action: "dismiss" },
      }),
    );
    expect(dismissed.error).toBe(false);
    const stored = ydoc.getMap(Y_MAP_ANNOTATIONS).get(id) as Annotation;
    expect(stored.status).toBe("dismissed");
    expect(stored.resolvedBy).toBe("claude");
  });

  it("tandem_resolveAnnotation refuses accept on a suggestion it cannot apply", async () => {
    // The SECOND `accept-refused` reason, and the one the author check cannot
    // reach: a record Claude does NOT own, so it clears `own-annotation`, but
    // which carries `suggestedText`. `applySuggestion` is client-only, so an
    // MCP accept never applied it — it flipped status and left the document
    // untouched, which is the opposite of what the tool promised.
    const ydoc = setupDoc("mcp-unapplied-suggestion", "Hello world test content");
    withInternal(ydoc, () => {
      ydoc.getMap(Y_MAP_ANNOTATIONS).set("u_sugg", {
        id: "u_sugg",
        author: "user",
        type: "comment",
        audience: "outbound",
        range: { from: 0, to: 5 },
        content: "swap this word",
        suggestedText: "Goodbye",
        status: "pending",
        timestamp: 1,
        rev: 1,
      });
    });

    const accepted = parseResult(
      await client.callTool({
        name: "tandem_resolveAnnotation",
        arguments: { id: "u_sugg", action: "accept" },
      }),
    );
    expect(accepted.error).toBe(true);
    expect(accepted.code).toBe("ACCEPT_REFUSED");
    // The MESSAGE, not just the code: both reasons share one envelope, so a
    // code-only assertion passes with the two arms swapped — and swapping them
    // would tell the user their own comment is Claude's.
    expect(accepted.message).toContain("suggestedText");
    expect(accepted.message).not.toContain("Claude's own");

    // Refused means UNWRITTEN. The document text is the half that matters here:
    // the whole reason for this arm is that an accept must not silently leave
    // the suggestion unapplied while reporting success.
    const stored = ydoc.getMap(Y_MAP_ANNOTATIONS).get("u_sugg") as Annotation;
    expect(stored.status).toBe("pending");
    expect(stored.resolvedBy).toBeUndefined();
    expect(extractText(ydoc)).toContain("Hello world");

    // The control: the same record dismisses, so the refusal is keyed on the
    // accept transition and not on the record being unreachable.
    const dismissed = parseResult(
      await client.callTool({
        name: "tandem_resolveAnnotation",
        arguments: { id: "u_sugg", action: "dismiss" },
      }),
    );
    expect(dismissed.error).toBe(false);
    expect((ydoc.getMap(Y_MAP_ANNOTATIONS).get("u_sugg") as Annotation).status).toBe("dismissed");
  });
});

describe("MCP tool integration — tandem_exportAnnotations sidecar write (#314)", () => {
  it("writes a JSON sidecar next to the document and omits notes (ADR-027)", async () => {
    const docPath = uniqueDocPath();
    const sidecarPath = `${docPath}.annotations.json`;
    sidecarTempFiles.push(sidecarPath);

    const ydoc = setupDocAtPath("mcp-export-json", "Hello world test content", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);

    // A Claude comment (should appear) and a user-private note (must NOT appear).
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "A **public** comment");
    createAnnotation(map, ydoc, "note", rangeOf(6, 11, ydoc), "A private reminder");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: { format: "json", writeToDisk: true },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.writtenPath).toBe(sidecarPath);
    // Response itself excludes the note.
    expect(parsed.data.count).toBe(1);

    const raw = await fs.readFile(sidecarPath, "utf-8");
    // The note content must be entirely absent from the on-disk sidecar.
    expect(raw).not.toContain("A private reminder");
    // #2053: the JSON carries the stored source, neither converted nor stripped.
    expect(raw).toContain("A **public** comment");

    const onDisk = JSON.parse(raw);
    expect(onDisk.count).toBe(1);
    expect(onDisk.annotations).toHaveLength(1);
    expect(onDisk.annotations[0].type).toBe("comment");
    expect(onDisk.annotations.some((a: Annotation) => a.type === "note")).toBe(false);
  });

  it("writes a markdown sidecar with the .annotations.md extension", async () => {
    const docPath = uniqueDocPath();
    const sidecarPath = `${docPath}.annotations.md`;
    sidecarTempFiles.push(sidecarPath);

    const ydoc = setupDocAtPath("mcp-export-md", "Hello world test content", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "A public comment");
    createAnnotation(map, ydoc, "note", rangeOf(6, 11, ydoc), "A private reminder");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: { writeToDisk: true },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.writtenPath).toBe(sidecarPath);

    const raw = await fs.readFile(sidecarPath, "utf-8");
    expect(raw).toContain("# Document Review");
    expect(raw).toContain("A public comment");
    expect(raw).toContain("Status: Pending");
    expect(raw).not.toContain("A private reminder");
  });

  // #1654: this is the caller-named POSITIVE CONTROL for the suffix pin -- the
  // fixture name is `.annotations.json` deliberately, not incidentally. Without
  // it, a pin that refuses every caller-named path satisfies all the negatives
  // in `export-path-canonicalization.test.ts`. Do not "tidy" the suffix away.
  it("honors a custom outputPath", async () => {
    const docPath = uniqueDocPath();
    const customPath = join(
      tmpdir(),
      `tandem-custom-${Date.now()}-${Math.random().toString(36).slice(2)}.annotations.json`,
    );
    sidecarTempFiles.push(customPath);

    const ydoc = setupDocAtPath("mcp-export-custom", "Hello world", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "Custom path comment");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: { format: "json", writeToDisk: true, outputPath: customPath },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    // `customPath`'s leaf does not exist yet, so `annotations.ts` realpath's
    // its PARENT (the ENOENT branch, :874-879) and rejoins the basename. They
    // coincide here, but not on macOS, where `/var/folders` is itself a
    // symlink (#1855).
    expect(parsed.data.writtenPath).toBe(
      join(await fs.realpath(join(customPath, "..")), basename(customPath)),
    );
    const raw = await fs.readFile(customPath, "utf-8");
    expect(raw).toContain("Custom path comment");
  });

  it("rejects writeToDisk for upload:// (and scratchpad) documents", async () => {
    const ydoc = setupDocAtPath(
      "mcp-export-upload",
      "Hello world",
      "upload://abc123/uploaded.md",
      "upload",
    );
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "Some comment");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: { format: "json", writeToDisk: true },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("INVALID_PATH");
  });

  it("does not write a sidecar when writeToDisk is omitted", async () => {
    const docPath = uniqueDocPath();
    const sidecarPath = `${docPath}.annotations.json`;

    const ydoc = setupDocAtPath("mcp-export-nodisk", "Hello world", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "A comment");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: { format: "json" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.writtenPath).toBeUndefined();
    await expect(fs.access(sidecarPath)).rejects.toThrow();
  });

  // For Zod schema rejections (refine failures), the MCP server returns a
  // content payload whose `text` starts with "Input validation error: ...". This is
  // a separate response shape from handler-level mcpError() (which returns
  // structured JSON). Tests that expect Zod rejection use rawErrorText().
  function rawErrorText(result: CallToolResponse) {
    const content = result.content as Array<{ type: string; text?: string }>;
    const textContent = content.find((c) => c.type === "text");
    return textContent?.text ?? "";
  }

  it("rejects a relative outputPath at schema level", async () => {
    const docPath = uniqueDocPath();
    const ydoc = setupDocAtPath("mcp-export-relative", "Hello world", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "x");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: { format: "json", writeToDisk: true, outputPath: "subdir/foo.json" },
    });
    const errText = rawErrorText(result);
    expect(errText).toMatch(/^Input validation error/);
    expect(errText).toMatch(/absolute path/i);
  });

  it("appends default sidecar filename when outputPath is an existing directory", async () => {
    const docPath = uniqueDocPath();
    const targetDir = join(
      tmpdir(),
      `tandem-export-dir-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await fs.mkdir(targetDir, { recursive: true });

    const ydoc = setupDocAtPath("mcp-export-dir", "Hello world", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "dir-target comment");

    try {
      const result = await client.callTool({
        name: "tandem_exportAnnotations",
        arguments: { format: "json", writeToDisk: true, outputPath: targetDir },
      });
      const parsed = parseResult(result);
      expect(parsed.error).toBe(false);
      // `targetDir` exists, so `annotations.ts` realpath's it directly (the
      // existing-directory branch, :849-855) before appending the default
      // filename. They coincide here, but not on macOS, where `/var/folders`
      // is itself a symlink (#1855).
      const expectedRealFile = join(
        await fs.realpath(targetDir),
        basename(docPath) + ".annotations.json",
      );
      expect(parsed.data.writtenPath).toBe(expectedRealFile);
      const raw = await fs.readFile(expectedRealFile, "utf-8");
      expect(raw).toContain("dir-target comment");
    } finally {
      await fs.rm(targetDir, { recursive: true, force: true });
    }
  });

  // Windows-prefix variants are rejected at the schema level (via the second
  // Zod refine) on every platform — defense in depth even on POSIX servers
  // since a Windows client can supply crafted paths to a Linux/macOS sidecar.
  // On Linux these inputs would also fail the isAbsolute refine; we just
  // confirm the MCP layer rejects them. The exact message can come from
  // either refine depending on platform ordering.
  it("rejects outputPath with \\\\?\\ extended-length prefix", async () => {
    const docPath = uniqueDocPath();
    const ydoc = setupDocAtPath("mcp-export-unc1", "Hello world", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "x");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: {
        format: "json",
        writeToDisk: true,
        outputPath: "\\\\?\\C:\\Users\\foo\\out.json",
      },
    });
    const errText = rawErrorText(result);
    expect(errText).toMatch(/^Input validation error/);
  });

  it("rejects outputPath with \\\\?\\UNC\\ extended UNC prefix", async () => {
    const docPath = uniqueDocPath();
    const ydoc = setupDocAtPath("mcp-export-unc2", "Hello world", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "x");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: {
        format: "json",
        writeToDisk: true,
        outputPath: "\\\\?\\UNC\\evil\\share\\out.json",
      },
    });
    const errText = rawErrorText(result);
    expect(errText).toMatch(/^Input validation error/);
  });

  it("rejects outputPath with bare \\\\server\\share UNC", async () => {
    const docPath = uniqueDocPath();
    const ydoc = setupDocAtPath("mcp-export-unc3", "Hello world", docPath);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    createAnnotation(map, ydoc, "comment", rangeOf(0, 5, ydoc), "x");

    const result = await client.callTool({
      name: "tandem_exportAnnotations",
      arguments: {
        format: "json",
        writeToDisk: true,
        outputPath: "\\\\server\\share\\out.json",
      },
    });
    const errText = rawErrorText(result);
    expect(errText).toMatch(/^Input validation error/);
  });
});

describe("MCP tool integration — navigation tools", () => {
  it("tandem_search finds text matches", async () => {
    setupDoc("mcp-nav-1", "The quick brown fox jumps");

    const result = await client.callTool({
      name: "tandem_search",
      arguments: { query: "quick" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.count).toBe(1);
    expect(parsed.data.matches[0].text).toBe("quick");
  });

  /**
   * #1795, at the surface the bug actually lives on. Without this, an
   * implementation that ships the worker but leaves `searchText` wired into the
   * handler is green on every module-level assertion above.
   */
  it("tandem_search with regex: true leaves the event loop free", async () => {
    const haystack = `${"a".repeat(30)}!`;
    setupDoc("mcp-nav-redos", haystack);

    // Speed-independent witnesses (#1911): the old `ticks > 10` was a tick RATE,
    // which load or Windows' timer granularity drags down with nothing blocked.
    const t0 = Date.now();
    const {
      value: result,
      ticks,
      maxGapMs,
      execs,
    } = await observeMainThread(haystack, "^(a|a)+$", () =>
      client.callTool({
        name: "tandem_search",
        arguments: { query: "^(a|a)+$", regex: true },
      }),
    );
    const elapsed = Date.now() - t0;

    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.truncated).toBe(true);
    expect(parsed.data.reason).toBe("timeout");
    expect(elapsed).toBeGreaterThan(1500);
    expect(execs, "the pattern ran on the main thread").toBe(0);
    expect(ticks, "the search settled without the event loop turning").toBeGreaterThanOrEqual(1);
    expect(maxGapMs, "the event loop was blocked mid-search").toBeLessThan(1000);

    // The advice rides as an ADDITIONAL text block, so the envelope block that
    // every helper reads at content[0] is untouched and `structuredContent`
    // stays byte-identical to `data`.
    const content = result.content as Array<{ type: string; text?: string }>;
    expect(content.length).toBeGreaterThan(1);
    expect(content[content.length - 1].text).toMatch(/Results are incomplete \(timeout\)/);
  }, 15_000);

  it("tandem_search reports an oversized literal query as FORMAT_ERROR", async () => {
    setupDoc("mcp-nav-oversized", "hello world");

    // `regex: false` — the DEFAULT path. V8 caps a compiled pattern's source at
    // 32,768 characters and `escapeRegex` only lengthens, so this throws at
    // construction. Without the try/catch in `searchText` the throw reaches
    // `withErrorBoundary` and comes back as INTERNAL_ERROR with all 33,000
    // characters echoed into the envelope — which is the distinction this case
    // exists to make. A query that is too long is the caller's fault, and
    // INTERNAL_ERROR is not in this tool's documented error set.
    const result = await client.callTool({
      name: "tandem_search",
      arguments: { query: "a".repeat(33_000) },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("FORMAT_ERROR");
  }, 15_000);

  it("tandem_search reports an oversized REGEX query as FORMAT_ERROR too", async () => {
    setupDoc("mcp-nav-oversized-regex", "hello world");

    // Same class on the worker path, and it used to be worse there: the throw
    // comes from `exec`, outside the worker's construction-only try, so it went
    // uncaught, killed the thread, and surfaced as INTERNAL_ERROR.
    const result = await client.callTool({
      name: "tandem_search",
      arguments: { query: "a".repeat(40_000), regex: true },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("FORMAT_ERROR");

    // And the worker survived it — the next regex search still works.
    const after = await client.callTool({
      name: "tandem_search",
      arguments: { query: "w.rld", regex: true },
    });
    expect(parseResult(after).data.count).toBe(1);
  }, 15_000);

  it("tandem_search returns SEARCH_BUSY once the regex queue is full", async () => {
    setupDoc("mcp-nav-busy", `${"a".repeat(18)}Q`.repeat(60));

    const call = () =>
      client.callTool({
        name: "tandem_search",
        arguments: { query: "(a+)+z|Q", regex: true },
      });
    const results = await Promise.all([call(), call(), call(), call(), call()]);

    // Same shape as `rawErrorText` elsewhere in this file: an error envelope has
    // no `structuredContent`, so `withStructuredErrors` marks it `isError` and
    // the structured helpers reject it by design. Read the text envelope.
    const codes = results.map((r) => parseResult(r).code);
    expect(codes.filter((c) => c === "SEARCH_BUSY")).toHaveLength(1);
    expect(results.filter((r) => parseResult(r).error === false)).toHaveLength(4);
  }, 15_000);

  it("tandem_resolveRange returns range for found text", async () => {
    setupDoc("mcp-nav-2", "Hello world");

    const result = await client.callTool({
      name: "tandem_resolveRange",
      arguments: { pattern: "world" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.from).toBe(6);
    expect(parsed.data.to).toBe(11);
    expect(parsed.data.occurrence).toBe(1);
    expect(parsed.data.totalCount).toBe(1);
    expect(parsed.data.ambiguous).toBe(false);
  });

  it("tandem_resolveRange flags an ambiguous substring match (#2114)", async () => {
    setupDoc("mcp-nav-ambig-1", "a replacement is for replaceme here");

    const result = await client.callTool({
      name: "tandem_resolveRange",
      arguments: { pattern: "replaceme" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.from).toBe(2);
    expect(parsed.data.to).toBe(11);
    expect(parsed.data.occurrence).toBe(1);
    expect(parsed.data.totalCount).toBe(2);
    expect(parsed.data.ambiguous).toBe(true);
  });

  it("tandem_resolveRange reports totalCount for an explicit occurrence (#2114)", async () => {
    setupDoc("mcp-nav-ambig-2", "a replacement is for replaceme here");

    const result = await client.callTool({
      name: "tandem_resolveRange",
      arguments: { pattern: "replaceme", occurrence: 2 },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.from).toBe(21);
    expect(parsed.data.to).toBe(30);
    expect(parsed.data.occurrence).toBe(2);
    expect(parsed.data.totalCount).toBe(2);
    expect(parsed.data.ambiguous).toBe(true);
  });

  it("tandem_resolveRange counts a unique space-class fallback match as unambiguous (#2114)", async () => {
    setupDoc("mcp-nav-ambig-3", "price is 5 dollars today");

    const result = await client.callTool({
      name: "tandem_resolveRange",
      arguments: { pattern: "5 dollars" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.text).toBe("5 dollars");
    expect(parsed.data.totalCount).toBe(1);
    expect(parsed.data.ambiguous).toBe(false);
  });

  it("tandem_resolveRange miss still reports the total in the INVALID_RANGE message (#2114)", async () => {
    setupDoc("mcp-nav-ambig-4", "foo bar foo");

    const result = await client.callTool({
      name: "tandem_resolveRange",
      arguments: { pattern: "foo", occurrence: 5 },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("INVALID_RANGE");
    expect(parsed.message).toContain("found 2 total");
  });

  it("tandem_status updates awareness when text param is provided", async () => {
    const ydoc = setupDoc("mcp-nav-3", "Hello world");

    const result = await client.callTool({
      name: "tandem_status",
      arguments: { text: "Reviewing..." },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.status).toBe("Reviewing...");
    // The echo alone would pass for a handler that never writes: read the
    // document's awareness entry the editor's status bar renders from.
    const claude = ydoc.getMap(Y_MAP_AWARENESS).get(Y_MAP_CLAUDE) as
      | { status?: string; active?: boolean }
      | undefined;
    expect(claude?.status).toBe("Reviewing...");
    expect(claude?.active).toBe(true);
  });
});

describe("MCP tool integration — awareness tools", () => {
  it("tandem_checkInbox returns inbox state", async () => {
    setupDoc("mcp-aw-1", "Hello world");

    const result = await client.callTool({
      name: "tandem_checkInbox",
      arguments: {},
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.summary).toBeDefined();
    expect(parsed.data.hasNew).toBe(false);
  });

  it("tandem_checkInbox delivers chat sent with no document open", async () => {
    // The bug: the handler returned NO_DOCUMENT before reading chat, which
    // lives in CTRL_ROOM, so a chat typed with every tab closed never reached
    // Tandem's Claude. beforeEach leaves no document open and none active.
    expect(getOpenDocs().size).toBe(0);
    const chat = seedUserChat("msg_no_doc", "open my notes file please");

    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));

    expect(parsed.error).toBe(false);
    expect(parsed.data.hasNew).toBe(true);
    expect(parsed.data.chatMessages).toEqual([
      expect.objectContaining({ id: "msg_no_doc", text: "open my notes file please" }),
    ]);
    expect(parsed.data.summary.startsWith("No document is open. ")).toBe(true);
    expect(parsed.data.summary).toContain(CHAT_ACK_DIRECTIVE);
    // The summary must not nudge an unasked open.
    expect(parsed.data.summary).not.toContain("tandem_open");
    expect(parsed.data.mode).toBe("tandem");
    expect(parsed.data.userActions).toEqual([]);
    expect(parsed.data.userResponses).toEqual([]);
    expect(parsed.data.userReplies).toEqual([]);
    expect(parsed.data.activity).toEqual({
      documentId: null,
      isTyping: false,
      cursor: null,
      lastEdit: null,
      selectedText: null,
      selectionAt: null,
    });
    // Stamped read, so the next poll does not deliver it twice.
    expect((chat.get("msg_no_doc") as ChatMessage).read).toBe(true);
    const again = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(again.data.chatMessages).toEqual([]);
    expect(again.data.hasNew).toBe(false);
    expect(again.data.summary).toBe("No document is open. No new actions.");
  });

  it("tandem_checkInbox still delivers chat when the documentId it names is closed", async () => {
    // A multi-document session passes documentId explicitly (the skill tells
    // it to). If the user then closes that tab and chats, a NO_DOCUMENT here
    // would hide the chat on every poll, and its "Call tandem_open first" text
    // invited an unasked open.
    const open = setupDoc("mcp-aw-other-open", "Still open");
    withInternal(open, () =>
      open.getMap(Y_MAP_ANNOTATIONS).set("u_other_open", {
        id: "u_other_open",
        author: "user",
        type: "comment",
        audience: "outbound",
        range: { from: 0, to: 5 },
        content: "a comment on the document that IS open",
        status: "pending",
        timestamp: 1,
        rev: 1,
      }),
    );
    const chat = seedUserChat("msg_closed_id", "never mind that file");

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_checkInbox",
        arguments: { documentId: "mcp-aw-closed-tab" },
      }),
    );

    expect(parsed.error).toBe(false);
    expect(parsed.data.chatMessages.map((m: { id: string }) => m.id)).toEqual(["msg_closed_id"]);
    expect(parsed.data.summary).toContain("Document mcp-aw-closed-tab is not open");
    expect(parsed.data.summary).not.toContain("tandem_open");
    // Nothing from the document that IS open leaks into a poll naming another,
    // and it is not consumed by that poll either: the next poll against the
    // active document still surfaces it.
    expect(parsed.data.userActions).toEqual([]);
    expect((chat.get("msg_closed_id") as ChatMessage).read).toBe(true);
    const active = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(active.data.userActions.map((a: { id: string }) => a.id)).toEqual(["u_other_open"]);
  });

  it("tandem_checkInbox treats an empty documentId as omitted", async () => {
    // `""` reached getCurrentDoc as an id and resolved to nothing, even with a
    // document active. Positive anchor: the active document's activity comes
    // back, which only a resolved store can produce.
    const ydoc = setupDoc("mcp-aw-empty-id", "Hello world");
    withInternal(ydoc, () =>
      ydoc
        .getMap(Y_MAP_USER_AWARENESS)
        .set(Y_MAP_ACTIVITY, { isTyping: true, cursor: 3, lastEdit: Date.now() }),
    );
    const parsed = parseResult(
      await client.callTool({ name: "tandem_checkInbox", arguments: { documentId: "" } }),
    );
    expect(parsed.error).toBe(false);
    expect(parsed.data.summary.startsWith("No document")).toBe(false);
    expect(parsed.data.activity.cursor).toBe(3);
  });

  it("tandem_checkInbox reads open tabs even when none is active (#2187)", async () => {
    // This used to answer "No document is active … only chat is shown" and
    // return nothing from the open tab. A default poll now reads every open
    // document, so the comment comes back; only `activity` is empty.
    const ydoc = setupDoc("mcp-aw-inactive", "Hello world");
    seedOpenComment(ydoc, "u_inactive", "on a tab that is not active");
    setActiveDocId(null);
    seedUserChat("msg_inactive", "hi");

    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));

    expect(parsed.error).toBe(false);
    expect(parsed.data.summary.startsWith("No document")).toBe(false);
    expect(parsed.data.summary).toContain("none is active");
    expect(parsed.data.summary).toContain("mcp-aw-inactive.md");
    expect(
      parsed.data.userActions.map((a: { id: string; documentId: string }) => [a.id, a.documentId]),
    ).toEqual([["u_inactive", "mcp-aw-inactive"]]);
    expect(parsed.data.activity.documentId).toBeNull();
    expect(parsed.data.chatMessages.map((m: { id: string }) => m.id)).toEqual(["msg_inactive"]);
  });

  describe("tandem_checkInbox across open documents (#2187)", () => {
    // Field case: five tabs open, a user comment on a background one, and a
    // default poll answered "No new actions." — indistinguishable from a quiet
    // poll. Claude found the comment only by polling each id on its own.
    it("returns a background document's comment, tagged with its documentId", async () => {
      const background = setupDoc("mcp-aw-bg", "Background text");
      seedOpenComment(background, "u_bg", "expand on this");
      const active = setupDoc("mcp-aw-fg", "Foreground text");
      withInternal(active, () =>
        active
          .getMap(Y_MAP_USER_AWARENESS)
          .set(Y_MAP_ACTIVITY, { isTyping: false, cursor: 4, lastEdit: Date.now() }),
      );

      const result = await client.callTool({ name: "tandem_checkInbox", arguments: {} });
      const parsed = parseResult(result);

      expect(parsed.error).toBe(false);
      expect(parsed.data.hasNew).toBe(true);
      expect(
        parsed.data.userActions.map((a: { id: string; documentId: string }) => [
          a.id,
          a.documentId,
        ]),
      ).toEqual([["u_bg", "mcp-aw-bg"]]);
      // The cue that a follow-up must carry the item's documentId, by file.
      expect(parsed.data.summary).toContain("documents other than the active one: mcp-aw-bg.md");
      expect(parsed.data.summary).toContain("Pass each item's documentId");
      // `activity` is the ACTIVE document's, and says so.
      expect(parsed.data.activity.documentId).toBe("mcp-aw-fg");
      expect(parsed.data.activity.cursor).toBe(4);
      // The wire shape the SDK validates: a missing documentId on any item
      // would fail the WHOLE response after the ledgers were stamped.
      expect(() =>
        z
          .object(checkInboxOutputShape)
          .parse((result as { structuredContent: unknown }).structuredContent),
      ).not.toThrow();
    });

    it("shares the ledger with explicit polls, in both directions", async () => {
      const background = setupDoc("mcp-aw-ledger-bg", "Background text");
      seedOpenComment(background, "u_ledger_bg", "first");
      setupDoc("mcp-aw-ledger-fg", "Foreground text");

      // Explicit poll of the ACTIVE document: the background comment is not
      // its item, and is not consumed by it.
      const narrow = parseResult(
        await client.callTool({
          name: "tandem_checkInbox",
          arguments: { documentId: "mcp-aw-ledger-fg" },
        }),
      );
      expect(narrow.data.userActions).toEqual([]);
      expect(narrow.data.summary).not.toContain("other than the active one");

      const first = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );
      expect(first.data.userActions.map((a: { id: string }) => a.id)).toEqual(["u_ledger_bg"]);

      // Once surfaced by a default poll, neither a default nor a named poll
      // returns it again.
      const again = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );
      expect(again.data.userActions).toEqual([]);
      expect(again.data.summary).toBe("No new actions.");
      const named = parseResult(
        await client.callTool({
          name: "tandem_checkInbox",
          arguments: { documentId: "mcp-aw-ledger-bg" },
        }),
      );
      expect(named.data.userActions).toEqual([]);
    });

    it("validates every bucket's wire shape for background items", async () => {
      // A missing `documentId` on ANY item fails the whole response at the SDK,
      // after every ledger was stamped. So all three buckets, from a background
      // document, go through the declared schema.
      const background = setupDoc("mcp-aw-shape-bg", "Background text here");
      withInternal(background, () => {
        background.getMap(Y_MAP_ANNOTATIONS).set("c_dismissed_bg", {
          id: "c_dismissed_bg",
          author: "claude",
          type: "comment",
          audience: "outbound",
          range: { from: 0, to: 5 },
          content: "a suggestion of Claude's",
          status: "dismissed",
          timestamp: 1,
          rev: 1,
        });
        background.getMap(Y_MAP_ANNOTATION_REPLIES).set("r_bg", {
          id: "r_bg",
          annotationId: "c_dismissed_bg",
          author: "user",
          text: "a reply on the background thread",
          timestamp: 2,
        });
      });
      seedOpenComment(background, "u_shape_bg", "a comment");
      setupDoc("mcp-aw-shape-fg", "Foreground text");

      const result = await client.callTool({ name: "tandem_checkInbox", arguments: {} });
      const data = z
        .object(checkInboxOutputShape)
        .parse((result as { structuredContent: unknown }).structuredContent);

      expect(data.userActions.map((a) => a.documentId)).toEqual(["mcp-aw-shape-bg"]);
      expect(data.userResponses.map((r) => [r.id, r.documentId])).toEqual([
        ["c_dismissed_bg", "mcp-aw-shape-bg"],
      ]);
      expect(data.userReplies.map((r) => [r.id, r.documentId])).toEqual([
        ["r_bg", "mcp-aw-shape-bg"],
      ]);
    });

    it("loses nothing when a background document's reply read throws (#2187 review)", async () => {
      // The isolation discards a throwing document's results, so no ledger
      // entry may be stamped before the last read that can throw. Reading the
      // threads after the comment stamps lost the comment for the server run.
      const background = setupDoc("mcp-aw-replythrow-bg", "Background text");
      seedOpenComment(background, "u_replythrow_bg", "do not lose me");
      setupDoc("mcp-aw-replythrow-fg", "Foreground text");
      // The fault goes on `reconciled()`, the entry point of every Claude-facing
      // reply read (the reply gate requires its token); `listReplies` is the raw
      // accessor and is no longer on that path.
      const real = YDocStore.prototype.reconciled;
      const spy = vi.spyOn(YDocStore.prototype, "reconciled").mockImplementation(function (
        this: YDocStore,
      ) {
        if (this.documentId === "mcp-aw-replythrow-bg") throw new Error("reply read failed");
        return real.call(this);
      });
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => err.mockRestore());

      const broken = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );
      expect(broken.data.userActions).toEqual([]);
      expect(broken.data.summary).toContain("Could not read document mcp-aw-replythrow-bg");

      spy.mockRestore();
      const healed = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );
      expect(healed.data.userActions.map((a: { id: string }) => a.id)).toEqual(["u_replythrow_bg"]);
    });

    it("reads the active document once and lists its items first", async () => {
      const background = setupDoc("mcp-aw-order-bg", "Background text");
      seedOpenComment(background, "u_order_bg", "background");
      const active = setupDoc("mcp-aw-order-fg", "Foreground text");
      seedOpenComment(active, "u_order_fg", "foreground");
      const spy = vi.spyOn(YDocStore.prototype, "getUserAwareness");
      onTestFinished(() => spy.mockRestore());

      const parsed = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );

      expect(parsed.data.userActions.map((a: { id: string }) => a.id)).toEqual([
        "u_order_fg",
        "u_order_bg",
      ]);
      // Only the active document's activity is wanted, so only it is read.
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("never returns a background document's note, private comment or Solo-held comment", async () => {
      const background = setupDoc("mcp-aw-private-bg", "Background text here");
      withInternal(background, () => {
        const map = background.getMap(Y_MAP_ANNOTATIONS);
        map.set("n_bg", {
          id: "n_bg",
          author: "user",
          type: "note",
          audience: "private",
          range: { from: 0, to: 5 },
          content: "a personal note",
          status: "pending",
          timestamp: 1,
          rev: 1,
        });
        map.set("p_bg", {
          id: "p_bg",
          author: "user",
          type: "comment",
          audience: "private",
          range: { from: 0, to: 5 },
          content: "a private comment",
          status: "pending",
          timestamp: 1,
          rev: 1,
        });
      });
      setupDoc("mcp-aw-private-fg", "Foreground text");

      const parsed = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );
      expect(parsed.data.userActions).toEqual([]);
      expect(JSON.stringify(parsed.data)).not.toContain("a personal note");
      expect(JSON.stringify(parsed.data)).not.toContain("a private comment");

      // Solo holds a background comment exactly as it holds an active one.
      const ctrl = getOrCreateDocument(CTRL_ROOM);
      withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, "solo"));
      seedOpenComment(background, "u_held_bg", "held in solo");
      const held = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
      expect(held.data.userActions).toEqual([]);
      withInternal(ctrl, () => ctrl.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, "tandem"));
      const released = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );
      expect(released.data.userActions.map((a: { id: string }) => a.id)).toEqual(["u_held_bg"]);
    });
  });

  it("with nothing open, a chat asking for a file can be read, opened and answered", async () => {
    // Bryan: "tandem's claude can open documents for the user, even if none
    // are already open". The whole round trip, from a cold start.
    expect(getOpenDocs().size).toBe(0);
    const filePath = join(tmpdir(), `chat-no-doc-open-${Date.now()}.md`);
    await fs.writeFile(filePath, "# Notes\n\nSome text.\n");
    // One cleanup, so the order is fixed: close the real open (its watcher and
    // session) BEFORE deleting the file it watches.
    const cleanup: { openedId?: string } = {};
    onTestFinished(async () => {
      if (cleanup.openedId) await closeDocumentById(cleanup.openedId);
      await fs.rm(filePath, { force: true });
    });
    seedUserChat("msg_open_request", `please open ${filePath}`);

    const inbox = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(inbox.data.chatMessages.map((m: { id: string }) => m.id)).toEqual(["msg_open_request"]);

    const opened = parseResult(
      await client.callTool({ name: "tandem_open", arguments: { filePath } }),
    );
    expect(opened.error).toBe(false);
    expect(opened.data.documentId).toBeTruthy();
    cleanup.openedId = opened.data.documentId;

    const reply = parseResult(
      await client.callTool({
        name: "tandem_reply",
        arguments: { text: "Opened it.", replyTo: "msg_open_request" },
      }),
    );
    expect(reply.error).toBe(false);
    expect(reply.data.warning).toBeUndefined();

    // And the inbox now polls against the opened document.
    const after = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(after.error).toBe(false);
    expect(after.data.summary.startsWith("No document")).toBe(false);
  });

  it("tandem_reply works with no document open, and the reply lands in chat", async () => {
    expect(getOpenDocs().size).toBe(0);
    const chat = seedUserChat("msg_reply_no_doc", "hello?");

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_reply",
        arguments: { text: "Hi. Nothing is open yet.", replyTo: "msg_reply_no_doc" },
      }),
    );

    expect(parsed.error).toBe(false);
    expect(parsed.data.sent).toBe(true);
    expect(parsed.data.warning).toBeUndefined();
    const reply = chat.get(parsed.data.messageId) as ChatMessage;
    expect(reply.author).toBe("claude");
    expect(reply.text).toBe("Hi. Nothing is open yet.");
    expect(reply.documentId).toBeUndefined();
    expect((chat.get("msg_reply_no_doc") as ChatMessage).read).toBe(true);
  });

  it("tandem_getActivity reports seeded typing activity, and nothing when there is none", async () => {
    // **This handler had no behavioural spec at all before Unit 8j-2.** Only
    // `license-gate-coverage.test.ts` named `tandem_getActivity`, and that
    // walks registration sites — it would pass against any handler body. The
    // unit repointed this one off a hand-rolled
    // `getOrCreateDocument(...).getMap(Y_MAP_USER_AWARENESS)` read onto
    // `store.getUserAwareness()`, which is a resolution path (equivalent by
    // construction: `getDocumentStore` IS `getCurrentDoc` +
    // `getOrCreateDocument`) that nothing would have reported breaking.
    //
    // Seeded on the DOCUMENT's map, not `CTRL_ROOM`'s: awareness is
    // per-document, unlike mode.
    const ydoc = setupDoc("mcp-aw-activity", "Hello world");
    withInternal(ydoc, () =>
      ydoc.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_ACTIVITY, {
        isTyping: true,
        cursor: 7,
        lastEdit: Date.now(),
      }),
    );

    const result = await client.callTool({
      name: "tandem_getActivity",
      arguments: {},
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.active).toBe(true);
    expect(parsed.data.isTyping).toBe(true);
    expect(parsed.data.cursor).toBe(7);

    // The control: a document with an empty awareness map takes the other
    // branch. Without it, a handler that returned a constant `active: true`
    // would satisfy every assertion above. `setupDoc` also makes THIS the
    // active document, so the seeded one is now reachable only by id.
    setupDoc("mcp-aw-activity-empty", "Hello world");
    const empty = parseResult(await client.callTool({ name: "tandem_getActivity", arguments: {} }));
    expect(empty.error).toBe(false);
    expect(empty.data.active).toBe(false);
    expect(empty.data.cursor).toBe(null);
    // `isTyping` is present on BOTH branches, and the assertion is `toBe(false)`
    // rather than a falsy check on purpose: this branch used to omit the field
    // entirely, which every `if (!isTyping)` read tolerated and every
    // `=== false` / `typeof` read did not. A falsy assertion here would pass
    // against the omission it exists to prevent.
    expect(empty.data.isTyping).toBe(false);

    // **And the `documentId` argument must still route.** The handler was
    // repointed from a hand-rolled `getCurrentDoc(documentId)` +
    // `getOrCreateDocument(...)` pair onto `getDocumentStore(documentId)`;
    // dropping the argument (`getDocumentStore()`) collapses every call to the
    // active document, which the two assertions above cannot tell apart.
    const byId = parseResult(
      await client.callTool({
        name: "tandem_getActivity",
        arguments: { documentId: "mcp-aw-activity" },
      }),
    );
    expect(byId.error).toBe(false);
    expect(byId.data.active).toBe(true);
    expect(byId.data.cursor).toBe(7);
  });

  it("tandem_checkInbox refreshes every unsurfaced annotation in ONE mcp-tagged transaction", async () => {
    // **This is the only spec that observes Unit 8j-2's A2 at the handler.**
    // The batch spec in `awareness-tools.test.ts` drives the exported function
    // with a fake refresher; the transaction spec in `document-store.test.ts`
    // drives the store method. Neither can see the wiring between them — so
    // restoring the master-shaped inline loop in the handler and refreshing per
    // item left all of them green, with N transactions instead of one and the
    // duplication A2 removed back in place.
    const ydoc = setupDoc("mcp-inbox-txn", "Hello world content here");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const first = createAnnotation(map, ydoc, "comment", rangeOf(6, 11, ydoc), "on world", {
      author: "user",
    });
    const second = createAnnotation(map, ydoc, "comment", rangeOf(12, 19, ydoc), "on content", {
      author: "user",
    });

    // Shift both anchors so the refresh must actually WRITE. Without this the
    // refresh is a no-op, the observer never fires, and an empty origin list
    // would satisfy a "not more than one transaction" reading for the wrong
    // reason.
    const frag = ydoc.getXmlFragment("default");
    const para = frag.get(0) as Y.XmlElement;
    const xtext = para.get(0) as Y.XmlText;
    withInternal(ydoc, () => xtext.insert(0, "XXX "));

    const origins: unknown[] = [];
    const observer = (events: Array<Y.YEvent<any>>, txn: Y.Transaction) => {
      const touched = events.some((e) =>
        [...e.changes.keys.keys()].some((k) => k === first || k === second),
      );
      if (touched) origins.push(txn.origin);
    };
    map.observeDeep(observer);
    try {
      const parsed = parseResult(
        await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
      );
      expect(parsed.error).toBe(false);
      expect(parsed.data.userActions.map((a: { id: string }) => a.id)).toStrictEqual([
        first,
        second,
      ]);
    } finally {
      map.unobserveDeep(observer);
    }

    expect(origins, "one batch, tagged mcp — not one transaction per annotation").toStrictEqual([
      MCP_ORIGIN,
    ]);
  });

  it("tandem_checkInbox reports the user's selection WITH its own timestamp (#1624)", async () => {
    // `getUserAwareness()`'s `selection` half is written by this unit and was
    // read by nothing in the suite: swapping its key for `Y_MAP_ACTIVITY`, or
    // returning `undefined` outright, stayed green everywhere while
    // `tandem_checkInbox` silently stopped telling Claude what the user has
    // highlighted.
    //
    // #1624: the two halves of `activity` come from two records with
    // independent ages. The timestamps are distinct so that `selectionAt`
    // echoing `lastEdit` (the wrong record) cannot pass.
    const T_SEL = 1_700_000_000_111;
    const T_EDIT = 1_700_000_999_999;
    const ydoc = setupDoc("mcp-inbox-selection", "Hello world");
    withInternal(ydoc, () => {
      const awareness = ydoc.getMap(Y_MAP_USER_AWARENESS);
      awareness.set(Y_MAP_SELECTION, {
        from: 6,
        to: 11,
        timestamp: T_SEL,
        textFingerprint: selectionFingerprint("world"),
      });
      awareness.set(Y_MAP_ACTIVITY, { isTyping: false, cursor: 11, lastEdit: T_EDIT });
    });

    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(parsed.error).toBe(false);
    expect(parsed.data.activity.selectedText).toBe("world");
    expect(parsed.data.activity.selectionAt).toBe(T_SEL);
    expect(parsed.data.activity.lastEdit).toBe(T_EDIT);
  });

  it("tandem_checkInbox nulls selectionAt with selectedText on a collapsed record (#1624)", async () => {
    // A collapse is written as `{from, to: from}` with a FRESH timestamp, so a
    // `selectionAt` read without the `hasSelection` term would report a time
    // for a selection that no longer exists.
    const ydoc = setupDoc("mcp-inbox-selection-collapsed", "Hello world");
    withInternal(ydoc, () =>
      ydoc
        .getMap(Y_MAP_USER_AWARENESS)
        .set(Y_MAP_SELECTION, { from: 6, to: 6, timestamp: 1_700_000_000_111 }),
    );

    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(parsed.error).toBe(false);
    expect(parsed.data.activity.selectedText).toBeNull();
    expect(parsed.data.activity.selectionAt).toBeNull();
  });

  it("tandem_checkInbox survives a selection record with no timestamp (#1624)", async () => {
    // `undefined` is not `null` to the SDK's structured-output validation: it
    // fails the WHOLE inbox response. The handler's `typeof` guard is the pin.
    const ydoc = setupDoc("mcp-inbox-selection-untimed", "Hello world");
    withInternal(ydoc, () =>
      ydoc
        .getMap(Y_MAP_USER_AWARENESS)
        .set(Y_MAP_SELECTION, { from: 6, to: 11, textFingerprint: selectionFingerprint("world") }),
    );

    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(parsed.error).toBe(false);
    expect(parsed.data.activity.selectedText).toBe("world");
    expect(parsed.data.activity.selectionAt).toBeNull();
  });

  /** Write a selection record on `ydoc` as the editor would (#1997). */
  function recordSelection(ydoc: Y.Doc, record: Record<string, unknown>) {
    withInternal(ydoc, () => ydoc.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_SELECTION, record));
  }

  async function inboxActivity() {
    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(parsed.error, "the whole inbox response must still validate").toBe(false);
    return parsed.data.activity as { selectedText: string | null; selectionAt: number | null };
  }

  it("tandem_checkInbox nulls a selection whose text an edit moved out from under it (#1997)", async () => {
    // The issue's scenario: the user selected "world", then left the tab, so no
    // editor re-records the selection. Claude's edit BEFORE the span shortens
    // the text; the old offsets [6, 11) still lie inside the document but now
    // hold "ld wi". Pre-fix the inbox reported that as the user's selection.
    const T_SEL = 1_700_000_000_111;
    const ydoc = setupDoc("mcp-inbox-selection-stale", "Hello world wide");
    recordSelection(ydoc, {
      from: 6,
      to: 11,
      timestamp: T_SEL,
      textFingerprint: selectionFingerprint("world"),
    });
    expect((await inboxActivity()).selectedText, "control: the record holds before the edit").toBe(
      "world",
    );

    const edit = parseResult(
      await client.callTool({ name: "tandem_edit", arguments: { from: 0, to: 5, newText: "Hi" } }),
    );
    expect(edit.error).toBe(false);
    expect(extractText(ydoc).slice(6, 11)).toBe("ld wi");

    const activity = await inboxActivity();
    expect(activity.selectedText).toBeNull();
    expect(activity.selectionAt).toBeNull();
  });

  it("tandem_checkInbox keeps a selection an edit AFTER the span did not move (#1997)", async () => {
    // A match check, not clear-on-edit: in the mounted editor a server edit
    // past the selection leaves it `eq`, so nothing re-records it and the
    // record must still read as the user's selection.
    const T_SEL = 1_700_000_000_222;
    const ydoc = setupDoc("mcp-inbox-selection-after", "Hello world");
    recordSelection(ydoc, {
      from: 6,
      to: 11,
      timestamp: T_SEL,
      textFingerprint: selectionFingerprint("world"),
    });

    const edit = parseResult(
      await client.callTool({ name: "tandem_edit", arguments: { from: 11, to: 11, newText: "!" } }),
    );
    expect(edit.error).toBe(false);
    expect(extractText(ydoc)).toBe("Hello world!");

    const activity = await inboxActivity();
    expect(activity.selectedText).toBe("world");
    expect(activity.selectionAt).toBe(T_SEL);
  });

  it("tandem_checkInbox fails closed on a selection record with no fingerprint (#1997)", async () => {
    // A record saved before #1997 (session restore) or by a writer that never
    // set one: the text cannot be checked, so it is not reported.
    const ydoc = setupDoc("mcp-inbox-selection-unprinted", "Hello world");
    recordSelection(ydoc, { from: 6, to: 11, timestamp: 1_700_000_000_333 });

    const activity = await inboxActivity();
    expect(activity.selectedText).toBeNull();
    expect(activity.selectionAt).toBeNull();
  });

  it("tandem_checkInbox nulls a selection whose end lies past the document (#1997)", async () => {
    // The fingerprint names the full intended text, so only the bounds check
    // can refuse it: `safeSlice` alone would clamp and report "world".
    const ydoc = setupDoc("mcp-inbox-selection-oob", "Hello world");
    recordSelection(ydoc, {
      from: 6,
      to: 20,
      timestamp: 1_700_000_000_444,
      textFingerprint: selectionFingerprint("world wide web"),
    });

    const activity = await inboxActivity();
    expect(activity.selectedText).toBeNull();
    expect(activity.selectionAt).toBeNull();
  });

  it("tandem_checkInbox nulls a selection with a negative start, never reporting a span it did not hash (#1997)", async () => {
    // `slice(-5, 11)` wraps to [6, 11) = "world" while `safeSlice` clamps to
    // [0, 11) = "Hello world": without narrowing first, this record would pass
    // the check on one span and report another.
    const ydoc = setupDoc("mcp-inbox-selection-negative", "Hello world");
    recordSelection(ydoc, {
      from: -5,
      to: 11,
      timestamp: 1_700_000_000_555,
      textFingerprint: selectionFingerprint("world"),
    });

    const activity = await inboxActivity();
    expect(activity.selectedText).toBeNull();
    expect(activity.selectionAt).toBeNull();
  });

  it("tandem_checkInbox narrows a non-string fingerprint to no selection (#1997)", async () => {
    // The record is client-written; a malformed field must cost only the
    // selection, never the validation of the whole response.
    const ydoc = setupDoc("mcp-inbox-selection-bad-print", "Hello world");
    recordSelection(ydoc, { from: 6, to: 11, timestamp: 1_700_000_000_666, textFingerprint: 42 });

    const activity = await inboxActivity();
    expect(activity.selectedText).toBeNull();
    expect(activity.selectionAt).toBeNull();
  });

  it("tandem_reply sends a chat message", async () => {
    setupDoc("mcp-aw-2", "Hello world");

    const result = await client.callTool({
      name: "tandem_reply",
      arguments: { text: "Got it, thanks!" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    expect(parsed.data.sent).toBe(true);
    expect(parsed.data.messageId).toMatch(/^msg_/);
  });

  it("tandem_reply tells the greeting's listeners (#2197), with no session id over an id-less transport", async () => {
    setupDoc("mcp-aw-greet", "Hello world");
    const seen = vi.fn();
    const bad = vi.fn(() => {
      throw new Error("listener bug");
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const off1 = onTandemReply(bad);
    const off2 = onTandemReply(seen);
    try {
      const parsed = parseResult(
        await client.callTool({ name: "tandem_reply", arguments: { text: "hello" } }),
      );
      // A throwing listener never fails the reply.
      expect(parsed.data.sent).toBe(true);
      expect(seen).toHaveBeenCalledTimes(1);
      // The session id is the first argument; with ownership on a second, the
      // transport fact, follows (#2358 PR 3b-2c, ownership-greeting.test.ts).
      expect(seen.mock.lastCall?.[0]).toBeUndefined();
      off2();
      await client.callTool({ name: "tandem_reply", arguments: { text: "again" } });
      expect(seen).toHaveBeenCalledTimes(1);
    } finally {
      off1();
      off2();
      errSpy.mockRestore();
    }
  });

  it("tandem_reply tags the hello only when the greeting classifier says so (#2227)", async () => {
    setupDoc("mcp-aw-greet-tag", "Hello world");
    const chat = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
    const seen: Array<{ sessionId: string | undefined; replyTo?: string; inProgress?: boolean }> =
      [];
    let answer: boolean | "throw" = true;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const off = setGreetingReplyClassifier((q) => {
      seen.push({ sessionId: q.sessionId, replyTo: q.replyTo, inProgress: q.inProgress });
      if (answer === "throw") throw new Error("classifier bug");
      return answer;
    });
    try {
      const hello = parseResult(
        await client.callTool({ name: "tandem_reply", arguments: { text: "Hi, I'm here." } }),
      );
      expect((chat.get(hello.data.messageId) as ChatMessage).greeting).toBe(true);
      // Asked with what the handler holds: no session id over this transport.
      expect(seen[0]).toEqual({ sessionId: undefined, replyTo: undefined, inProgress: undefined });

      answer = false;
      const plain = parseResult(
        await client.callTool({ name: "tandem_reply", arguments: { text: "A real answer." } }),
      );
      // Absent, not `false`: every other row stays byte-identical.
      expect(chat.get(plain.data.messageId) as ChatMessage).not.toHaveProperty("greeting");

      answer = "throw";
      const failed = parseResult(
        await client.callTool({ name: "tandem_reply", arguments: { text: "Still sends." } }),
      );
      expect(failed.data.sent).toBe(true);
      expect(chat.get(failed.data.messageId) as ChatMessage).not.toHaveProperty("greeting");
    } finally {
      off();
      errSpy.mockRestore();
    }
    // Unregistered: untagged.
    const after = parseResult(
      await client.callTool({ name: "tandem_reply", arguments: { text: "Later." } }),
    );
    expect(chat.get(after.data.messageId) as ChatMessage).not.toHaveProperty("greeting");
  });

  it("tandem_checkInbox tells Claude to acknowledge chat, and only when chat is present", async () => {
    setupDoc("mcp-aw-ack", "Hello world");
    const empty = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(empty.data.summary).not.toContain(CHAT_ACK_DIRECTIVE);

    const ctrl = getOrCreateDocument(CTRL_ROOM);
    const userMsg: ChatMessage = {
      id: "msg_ack_user",
      author: "user",
      text: "tighten section 2",
      timestamp: Date.now(),
      read: false,
    };
    withInternal(ctrl, () => ctrl.getMap(Y_MAP_CHAT).set(userMsg.id, userMsg));
    const withChat = parseResult(
      await client.callTool({ name: "tandem_checkInbox", arguments: {} }),
    );
    expect(withChat.data.summary).toContain(CHAT_ACK_DIRECTIVE);
    // The refusal sentence follows a scoped poll only (ownership on), which is
    // the poll that carries the `ownership` field: keyed on the response, not
    // on the flag, so the suite passes lit and dark (`TANDEM_OWNERSHIP=`).
    expect(withChat.data.summary.includes(CHAT_REFUSED_DIRECTIVE)).toBe(
      withChat.data.ownership !== undefined,
    );
  });

  it("tandem_reply records inProgress and marks the answered message read", async () => {
    setupDoc("mcp-aw-ack-2", "Hello world");
    const ctrl = getOrCreateDocument(CTRL_ROOM);
    const chat = ctrl.getMap(Y_MAP_CHAT);
    const userMsg: ChatMessage = {
      id: "msg_ack_pushed",
      author: "user",
      text: "pushed, never polled",
      timestamp: Date.now(),
      read: false,
    };
    withInternal(ctrl, () => chat.set(userMsg.id, userMsg));

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_reply",
        arguments: { text: "On it.", replyTo: userMsg.id, inProgress: true },
      }),
    );
    expect(parsed.error).toBe(false);
    const ack = chat.get(parsed.data.messageId) as ChatMessage;
    expect(ack.inProgress).toBe(true);
    expect(ack.replyTo).toBe(userMsg.id);
    expect((chat.get(userMsg.id) as ChatMessage).read).toBe(true);
    expect(parsed.data.warning).toBeUndefined();

    const stray = parseResult(
      await client.callTool({
        name: "tandem_reply",
        arguments: { text: "Done.", replyTo: "msg_does_not_exist" },
      }),
    );
    expect(stray.error).toBe(false);
    expect(stray.data.warning).toBe(REPLY_TO_UNMATCHED_WARNING);
  });

  it("tandem_reply and both supervisor turns carry the ack rule", async () => {
    const { tools } = await client.listTools();
    const reply = tools.find((t) => t.name === "tandem_reply");
    expect(reply?.description).toContain(CHAT_ACK_RULE);
    expect(Object.keys(reply?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["replyTo", "inProgress"]),
    );
    expect(CHAT_ACK_DIRECTIVE).toContain(CHAT_ACK_RULE);
    expect(SUPERVISOR_INITIAL_PROMPT).toContain(SUPERVISOR_ACK_CLAUSE);
    expect(SUPERVISOR_WAKE_PROMPT).toContain(SUPERVISOR_ACK_CLAUSE);
    // The rule itself must keep the two literals the editor keys on.
    for (const text of [CHAT_ACK_RULE, SUPERVISOR_ACK_CLAUSE]) {
      expect(text).toContain("replyTo");
      expect(text).toContain("inProgress: true");
    }
  });
});

describe("MCP tool integration — error handling", () => {
  it("withErrorBoundary catches unexpected errors gracefully", async () => {
    // Calling a tool that requires a document when none is open
    const result = await client.callTool({
      name: "tandem_search",
      arguments: { query: "test" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("NO_DOCUMENT");
  });
});

// #979 — append structured content + seed empty docs.
describe("MCP tool integration — tandem_appendContent (#979)", () => {
  it("seeds an empty document with real block structure", async () => {
    const ydoc = setupDoc("append-empty", "");
    expect(ydoc.getXmlFragment("default").length).toBe(0);

    const result = await client.callTool({
      name: "tandem_appendContent",
      arguments: { content: "# Title\n\n- a\n- b\n\nClosing para" },
    });
    const parsed = parseResult(result);
    expect(parsed.error).toBe(false);
    // heading + bulletList + paragraph = 3 top-level blocks
    expect(parsed.data.appended).toBe(true);
    expect(parsed.data.blockCount).toBeGreaterThanOrEqual(3);

    const outline = parseResult(
      await client.callTool({ name: "tandem_getOutline", arguments: {} }),
    );
    expect(outline.data.outline.some((h: { text: string }) => h.text === "Title")).toBe(true);

    const text = parseResult(
      await client.callTool({ name: "tandem_getTextContent", arguments: {} }),
    ).data.text;
    expect(text).toContain("# Title");
    expect(text).toContain("a");
    expect(text).toContain("b");
    expect(text).toContain("Closing para");
  });

  it("appends without disturbing an annotation on the pre-existing last block", async () => {
    const ydoc = setupDoc("append-preserve", "Hello world\n\nSecond block");
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    // "Second block" occupies flat offsets [13, 25] (see extractText layout).
    expect(extractText(ydoc).slice(13, 25)).toBe("Second block");
    const annId = createAnnotation(map, ydoc, "comment", rangeOf(13, 25, ydoc), "on last block");

    await client.callTool({
      name: "tandem_appendContent",
      arguments: { content: "## Appended\n\nNew tail." },
    });

    // Annotation survives and its range still resolves to the same text.
    const ann = map.get(annId) as { range: { from: number; to: number } } | undefined;
    expect(ann).toBeDefined();
    if (ann) {
      expect(extractText(ydoc).slice(ann.range.from, ann.range.to)).toBe("Second block");
    }
  });

  it("stamps only the appended blocks as Claude authorship, preserving earlier authorship", async () => {
    const ydoc = setupDoc("append-authorship", "Existing para");
    const authMap = ydoc.getMap(Y_MAP_AUTHORSHIP);
    // Pre-existing user authorship on block 0 must NOT be overwritten/re-stamped.
    authMap.set("user-pre", {
      id: "user-pre",
      author: "user",
      range: rangeOf(0, 13, ydoc).range,
      timestamp: Date.now(),
    });

    await client.callTool({
      name: "tandem_appendContent",
      arguments: { content: "# New" },
    });

    // The user entry is untouched.
    expect((authMap.get("user-pre") as { author: string }).author).toBe("user");

    // Exactly one new Claude entry, anchored over the APPENDED text ("New"),
    // NOT over the pre-existing "Existing para" (the flatCursor-priming bug).
    const claudeEntries = [...authMap.values()].filter(
      (e): e is { author: string; range: { from: number; to: number } } =>
        (e as { author?: string }).author === "claude",
    );
    expect(claudeEntries).toHaveLength(1);
    const full = extractText(ydoc);
    expect(full.slice(claudeEntries[0].range.from, claudeEntries[0].range.to)).toBe("New");
  });

  it("treats whitespace-only content as a no-op", async () => {
    const ydoc = setupDoc("append-blank", "Keep me");
    const before = extractText(ydoc);
    const parsed = parseResult(
      await client.callTool({ name: "tandem_appendContent", arguments: { content: "   \n\n  " } }),
    );
    expect(parsed.error).toBe(false);
    expect(parsed.data.blockCount).toBe(0);
    expect(extractText(ydoc)).toBe(before);
  });

  it("answers a too-deep Markdown argument as FILE_TOO_LARGE, changing nothing (#2610)", async () => {
    const ydoc = setupDoc("append-deep", "Keep me");
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_appendContent",
        arguments: { content: `${"> ".repeat(300)}x` },
      }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("FILE_TOO_LARGE");
    expect(parsed.message).toMatch(/Nothing was changed/);
    expect(parsed.message).not.toMatch(/Markdown file/);
    expect(extractText(ydoc)).toBe("Keep me");
  });

  it("answers a parse that cannot start as a retryable PARSE_BUSY (#2610)", async () => {
    const ydoc = setupDoc("append-busy", "Keep me");
    // Boot restore's shared parse budget, already spent: a large parse is not started.
    beginStartupRestore();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + RESTORE_PARSE_BUDGET_MS + 1);
    try {
      const parsed = parseResult(
        await client.callTool({
          name: "tandem_appendContent",
          arguments: { content: "x\n\n".repeat(INLINE_PARSE_MAX_CHARS) },
        }),
      );
      expect(parsed.error).toBe(true);
      expect(parsed.code).toBe("PARSE_BUSY");
    } finally {
      clock.mockRestore();
      endStartupRestore();
    }
    expect(extractText(ydoc)).toBe("Keep me");
  });

  it("tandem_editList answers a bad offset before a busy parser (#2610 review)", async () => {
    setupDoc("editlist-busy", "- one\n- two");
    beginStartupRestore();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + RESTORE_PARSE_BUDGET_MS + 1);
    try {
      const parsed = parseResult(
        await client.callTool({
          name: "tandem_editList",
          arguments: {
            at: 1.5,
            op: "insertAfter",
            markdown: "- x\n".repeat(INLINE_PARSE_MAX_CHARS),
          },
        }),
      );
      expect(parsed.error).toBe(true);
      expect(parsed.code).toBe("INVALID_RANGE");
    } finally {
      clock.mockRestore();
      endStartupRestore();
    }
  });

  it("words an argument's parse refusal without advice to split a file (#2610 review)", () => {
    expect(describeParseLimit("parse-time", true)).not.toMatch(/split/);
    expect(describeParseLimit("parse-time")).toMatch(/split/);
  });

  it("appends a code block as a real block", async () => {
    setupDoc("append-code", "");
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_appendContent",
        arguments: { content: "```js\nconst x = 1;\n```" },
      }),
    );
    expect(parsed.error).toBe(false);
    expect(parsed.data.blockCount).toBeGreaterThanOrEqual(1);
    const text = parseResult(
      await client.callTool({ name: "tandem_getTextContent", arguments: {} }),
    ).data.text;
    expect(text).toContain("const x = 1;");
  });

  it("rejects read-only documents", async () => {
    const ydoc = getOrCreateDocument("append-ro");
    populateYDoc(ydoc, "read only");
    addDoc("append-ro", {
      id: "append-ro",
      filePath: "/tmp/append-ro.docx",
      format: "docx",
      readOnly: true,
      source: "file",
    });
    setActiveDocId("append-ro");

    const parsed = parseResult(
      await client.callTool({ name: "tandem_appendContent", arguments: { content: "# nope" } }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("READ_ONLY");
  });

  it("rejects non-markdown documents", async () => {
    const ydoc = getOrCreateDocument("append-txt");
    populateYDoc(ydoc, "plain text");
    addDoc("append-txt", {
      id: "append-txt",
      filePath: "/tmp/append-txt.txt",
      format: "txt",
      readOnly: false,
      source: "file",
    });
    setActiveDocId("append-txt");

    const parsed = parseResult(
      await client.callTool({ name: "tandem_appendContent", arguments: { content: "# nope" } }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("FORMAT_ERROR");
  });
});

describe("MCP tool integration — tandem_scratchpad content seeding (#979)", () => {
  it("seeds a new scratchpad with structured content", async () => {
    const created = parseResult(
      await client.callTool({
        name: "tandem_scratchpad",
        arguments: { content: "# H\n\n- a\n- b" },
      }),
    );
    expect(created.error).toBe(false);
    expect(created.data.documentId).toBeTruthy();

    // openScratchpad sets the new doc active, so getOutline targets it.
    const outline = parseResult(
      await client.callTool({ name: "tandem_getOutline", arguments: {} }),
    );
    expect(outline.data.outline.some((h: { text: string }) => h.text === "H")).toBe(true);

    // Scratchpad content is deliberately NOT authorship-stamped (ephemeral).
    const ydoc = getOrCreateDocument(created.data.documentId);
    expect(ydoc.getMap(Y_MAP_AUTHORSHIP).size).toBe(0);
  });
});

describe("MCP tool integration — tandem_scratchpad seed refusals (#2610)", () => {
  it("words a too-deep seed as an argument, not a file, and leaves no document", async () => {
    const before = getOpenDocs().size;
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_scratchpad",
        arguments: { content: `${"> ".repeat(300)}x` },
      }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("FILE_TOO_LARGE");
    expect(parsed.message).toMatch(/Nothing was changed/);
    expect(parsed.message).not.toMatch(/Markdown file|previous version/);
    expect(getOpenDocs().size).toBe(before);
  });
});

describe("MCP tool integration — tandem_edit space-class snapshot (#1622)", () => {
  it("accepts a transcribed snapshot over an NBSP span, and still rejects a genuinely absent one", async () => {
    // **The call site, not the validator.** `positions.test.ts` passes
    // `normalizeSpaceClass` itself, so it measures the option's implementation
    // and never that `tandem_edit` opts in — deleting the flag from the handler
    // leaves every one of those specs green while the product still answers
    // RANGE_GONE for text that is right there.
    const NBSP = "\u00A0";
    const body = `We categorized emails,${NBSP}Teams chats, and more.`;
    const ydoc = setupDoc("edit-nbsp", body);

    const span = `categorized emails,${NBSP}Teams chats`;
    const from = body.indexOf(span);
    const to = from + span.length;

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: {
          from,
          to,
          newText: "those sources",
          // What a caller reading `tandem_getTextContent` transcribes: it cannot
          // see the U+00A0, so it sends an ordinary space.
          textSnapshot: span.replace(NBSP, " "),
        },
      }),
    );
    expect(parsed.error).toBe(false);
    expect(extractText(ydoc)).toContain("We those sources, and more.");

    // The control: normalization must not have turned the snapshot check off.
    // A handler that simply dropped `textSnapshot` would also pass the assertion
    // above.
    const gone = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 0, to: 2, newText: "X", textSnapshot: "not in this document" },
      }),
    );
    expect(gone.error).toBe(true);
    expect(gone.code).toBe("RANGE_GONE");
  });
});

/**
 * #1766 — Critical Rule 6 was ENDPOINT-only, so a `tandem_edit` range could step
 * straight over a heading prefix and delete the heading.
 *
 * Driven through the REGISTERED tool, because the predicate is not the thing at
 * risk: `document-edit.test.ts` is a local `applyEdit` mirror whose heading arm
 * is its own hand-copied endpoint-only check and which never calls
 * `validateRange` at all, so a spec added there would stay green with
 * `rejectHeadingInterior` never wired to the handler.
 */
describe("MCP tool integration — tandem_edit refuses a heading-spanning range (#1766)", () => {
  it("refuses the edit that used to delete the heading, and names the split", async () => {
    // The issue's measured case: "Para one" is [0, 8), the heading block starts
    // at 9 with `"## "` at [9, 12), "Head" runs [12, 16). Both endpoints of
    // [4, 13) clear the prefix, so the endpoint-only check said ok and the
    // cross-element branch produced "ParaXead\nTail".
    const ydoc = setupDoc("edit-heading-span", "Para one\n## Head\nTail");
    const before = extractText(ydoc);

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 4, to: 13, newText: "X" },
      }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("INVALID_RANGE");
    // Nothing else pins the one message this fix changes. "Target the text
    // content only" is unfollowable for an INTERIOR overlap — there is no
    // sub-range that both clears the prefix and covers what the caller asked to
    // replace — so the refusal has to name the remedy that exists.
    expect(parsed.message).toContain("split the edit at the heading boundary");

    // The document is untouched: the refusal is the fix, not a partial apply.
    expect(extractText(ydoc)).toBe(before);
    expect(extractText(ydoc)).toContain("## Head");

    // **The control.** Same document, same tool, a range wholly inside the
    // leading paragraph: it must still apply. Without this the spec is
    // satisfied by a `tandem_edit` that refuses everything.
    const ok = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 0, to: 4, newText: "Text" },
      }),
    );
    expect(ok.error).toBe(false);
    expect(extractText(ydoc)).toBe("Text one\n## Head\nTail");
  });
});

describe("MCP tool integration — tandem_edit empty-doc guidance (#979)", () => {
  it("returns EMPTY_DOCUMENT pointing at the seeding path", async () => {
    setupDoc("edit-empty", "");
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 0, to: 0, newText: "x" },
      }),
    );
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("EMPTY_DOCUMENT");
    expect(parsed.message).toContain("tandem_appendContent");
  });
});

/**
 * `tandem_edit` refuses a newline in a plaintext document (#1460, surface 3).
 *
 * The AI is the fourth producer of an unrepresentable break. `.txt` and every
 * other format routed through `plaintextAdapter` spell a paragraph boundary and
 * an intra-paragraph break identically as `"\n"`, so a newline inserted inside a
 * paragraph reopens as two paragraphs — the model and the bytes disagree and the
 * bytes win.
 *
 * It REFUSES rather than splitting. `tandem_edit` is documented and shaped as a
 * single-paragraph replacement, and `RANGE_MOVED`'s retry contract assumes the
 * range stays inside one block; silently turning one call into a structural
 * split would break that for a caller that cannot see it happened.
 *
 * Driven through the real McpServer, not a replica of the handler: the claim is
 * about where the guard sits relative to the readOnly check and the mutation, and
 * a hand-rolled copy of the branch would pass with the guard deleted from the
 * tool.
 */
describe("tandem_edit — plaintext newline guard (#1460)", () => {
  /** Same as `setupDoc` but with the format under test. */
  function setupPlaintextDoc(id: string, text: string, format: string) {
    const ydoc = getOrCreateDocument(id);
    populateYDoc(ydoc, text);
    addDoc(id, {
      id,
      filePath: `/tmp/${id}.${format}`,
      format,
      readOnly: false,
      source: "file",
    });
    setActiveDocId(id);
    return ydoc;
  }

  it("rejects a newline in a .txt document and leaves the text untouched", async () => {
    const ydoc = setupPlaintextDoc("edit-txt-nl", "alpha bravo", "txt");
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 0, to: 5, newText: "one\ntwo" },
      }),
    );

    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("INVALID_ARGUMENT");
    expect(parsed.message).toContain("txt");
    // The remedy has to be in the message: the AI cannot see the format.
    expect(parsed.message).toContain("tandem_edit per line");
    // tandem_appendContent is not a valid fallback — it refuses non-markdown
    // documents outright, so suggesting it here is a dead end (#1460 review).
    expect(parsed.message).not.toContain("tandem_appendContent");
    expect(extractText(ydoc), "refused, not partially applied").toBe("alpha bravo");
  });

  it("rejects a bare CR too", async () => {
    // `\r` alone is a line ending on classic Mac files, and `toLf` collapses it —
    // so it reaches the file as a break exactly like `\n` would.
    setupPlaintextDoc("edit-txt-cr", "alpha bravo", "txt");
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 0, to: 5, newText: "one\rtwo" },
      }),
    );
    expect(parsed.code).toBe("INVALID_ARGUMENT");
  });

  it("covers every plaintext-routed format, not just .txt", async () => {
    // The defect lives in the LOADER, and `getAdapter` falls back to
    // `plaintextAdapter` for anything that is not `md` or `docx` — so `html`,
    // `log`, `csv` and unknown extensions are all exposed. A guard keyed on the
    // literal string "txt" would have looked correct and covered one of them.
    for (const format of ["html", "log", "csv", "conf"]) {
      setupPlaintextDoc(`edit-${format}-nl`, "alpha bravo", format);
      const parsed = parseResult(
        await client.callTool({
          name: "tandem_edit",
          arguments: { from: 0, to: 5, newText: "one\ntwo" },
        }),
      );
      expect(parsed.code, format).toBe("INVALID_ARGUMENT");
    }
  });

  it("ALLOWS a newline in markdown — the negative control", async () => {
    // Without this the guard could be rejecting every newline everywhere and the
    // three tests above would all still pass. Markdown can represent an
    // intra-paragraph break, so this one must go through.
    const ydoc = setupPlaintextDoc("edit-md-nl", "alpha bravo", "md");
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 0, to: 5, newText: "one\ntwo" },
      }),
    );
    expect(parsed.error).toBeFalsy();
    expect(extractText(ydoc)).toBe("one\ntwo bravo");
  });

  it("ALLOWS a newline-free edit in .txt — the other control", async () => {
    const ydoc = setupPlaintextDoc("edit-txt-plain", "alpha bravo", "txt");
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 0, to: 5, newText: "one" },
      }),
    );
    expect(parsed.error).toBeFalsy();
    expect(extractText(ydoc)).toBe("one bravo");
  });
});

/**
 * The delivery-state join's pull half (Track B-1).
 *
 * Driven through the real McpServer rather than by calling the recorder
 * directly, because the fact under test is a property of WHERE the call sits in
 * `tandem_checkInbox`'s body — a unit test of `recordInboxPoll` would pass with
 * the call deleted from the tool entirely.
 */
describe("checkInbox stamps the pull path", () => {
  beforeEach(resetDeliveryStateForTests);
  afterEach(resetDeliveryStateForTests);

  it("records a poll when the tool dispatches", async () => {
    setupDoc("inbox-poll-doc", "Hello world");
    expect(getDeliveryState(Date.now(), 1).pollCount).toBe(0);

    await client.callTool({ name: "tandem_checkInbox", arguments: {} });

    const state = getDeliveryState(Date.now(), 1);
    expect(state.pollCount).toBe(1);
    // `sincePollMs`, not `lastPollAt` — the latter is a module-local, absent
    // from the exported `DeliveryState`, so asserting on it read as pinning the
    // timestamp while comparing `undefined` to null and passing for every
    // possible behaviour of `recordInboxPoll`. Nothing catches that: tsconfig
    // includes only `src/**`, and vitest strips types.
    expect(state.sincePollMs).not.toBeNull();
  });

  it("records a poll even when no document is open", async () => {
    // "A model reached for the inbox" is the only signal here written by a
    // model rather than by a transport, and it is equally true with nothing
    // open — the window a user is most likely to be told the pull path is dead.
    setActiveDocId(null);

    await client.callTool({ name: "tandem_checkInbox", arguments: {} });

    expect(getDeliveryState(Date.now(), 1).pollCount).toBe(1);
  });

  it("clears an outstanding forward, closing the join", async () => {
    setupDoc("inbox-join-doc", "Hello world");
    recordWakeForward(1_000);
    expect(getDeliveryState(1_500, 1).state).toBe("awaiting-poll");

    await client.callTool({ name: "tandem_checkInbox", arguments: {} });

    expect(getDeliveryState(Date.now(), 1).state).toBe("polled");
  });

  it("leaves the round open when a NAMED document pass throws before the chat read", async () => {
    // Why resolveDeliveryRound sits BELOW collectDocumentInbox: on a poll
    // naming one document, a throw in its pass reaches the error boundary with
    // no chat read, so closing the round first would report `polled` for a
    // message never delivered.
    setupDoc("inbox-throw-doc", "Hello world");
    const chat = seedUserChat("msg_throw", "still waiting");
    recordWakeForward(1_000);
    const spy = vi.spyOn(YDocStore.prototype, "getUserAwareness").mockImplementation(() => {
      throw new Error("awareness read failed");
    });
    onTestFinished(() => spy.mockRestore());

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_checkInbox",
        arguments: { documentId: "inbox-throw-doc" },
      }),
    );

    expect(spy).toHaveBeenCalled();
    expect(parsed.error).toBe(true);
    expect((chat.get("msg_throw") as ChatMessage).read).toBe(false);
    expect(getDeliveryState(Date.now(), 1).state).toBe("awaiting-poll");
  });

  it("isolates a throwing document on a DEFAULT poll (#2187)", async () => {
    // A default poll reads every open document, so one that cannot be read
    // must not take the others' items and the chat down with it. The summary
    // names the document by id only: the error can carry record text, notes
    // included (ADR-027), so it reaches stderr and nothing else.
    const broken = setupDoc("inbox-iso-broken", "Hello world");
    seedOpenComment(broken, "u_iso_broken", "on the broken document");
    const healthy = setupDoc("inbox-iso-healthy", "Other text");
    seedOpenComment(healthy, "u_iso_healthy", "on the healthy document");
    const chat = seedUserChat("msg_iso", "still there?");
    recordWakeForward(1_000);
    const real = YDocStore.prototype.listAnnotations;
    const spy = vi.spyOn(YDocStore.prototype, "listAnnotations").mockImplementation(function (
      this: YDocStore,
    ) {
      if (this.documentId === "inbox-iso-broken") throw new Error("SECRET NOTE TEXT");
      return real.call(this);
    });
    onTestFinished(() => spy.mockRestore());
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => err.mockRestore());

    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));

    expect(parsed.error).toBe(false);
    expect(parsed.data.userActions.map((a: { id: string }) => a.id)).toEqual(["u_iso_healthy"]);
    expect(parsed.data.summary).toContain("Could not read document inbox-iso-broken");
    expect(JSON.stringify(parsed.data)).not.toContain("SECRET NOTE TEXT");
    expect(err).toHaveBeenCalled();
    // The chat IS read on this poll, so the round closes, as a poll of any
    // other document always closed it.
    expect((chat.get("msg_iso") as ChatMessage).read).toBe(true);
    expect(getDeliveryState(Date.now(), 1).state).toBe("polled");
  });

  it("closes the join on a poll with no document open, because it reads chat", async () => {
    // This used to pin the OPPOSITE: the poll bailed out with NO_DOCUMENT
    // before the chat loop, so the round stayed open — and the user's chat,
    // sent with every tab closed, was never delivered at all. The poll now
    // reads chat with nothing open, so it is a real delivery and closes the
    // round. Asserted together with the chat read so `polled` is backed by a
    // message actually returned, not just by the call returning.
    setActiveDocId(null);
    seedUserChat("chat-join-no-doc", "are you there?");
    recordWakeForward(1_000);

    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));

    expect(parsed.error).toBe(false);
    expect(parsed.data.chatMessages.map((m: { id: string }) => m.id)).toEqual(["chat-join-no-doc"]);
    const state = getDeliveryState(Date.now(), 1);
    expect(state.state).toBe("polled");
    expect(state.pollCount).toBe(1);
  });
});

/**
 * An annotation's identity is its Y.Map key. A note stored under key K with a
 * stale `id: X`, beside the real comment X, used to collapse onto X: an older
 * client filed the user's note-thread reply under X, non-private, and
 * `tandem_getAnnotations` handed it to Claude in comment X's thread (ADR-027).
 * REGRESSION: drives only the tool, an API that exists on master.
 */
describe("MCP tool integration — annotation key identity", () => {
  it("REGRESSION: a note-thread reply filed under a stale id never reaches Claude", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const ydoc = setupDoc("key-identity-leak", "Hello world test");
    withInternal(ydoc, () => {
      const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
      map.set("X", {
        id: "X",
        author: "claude",
        type: "comment",
        audience: "outbound",
        range: { from: 0, to: 5 },
        content: "the real comment at X",
        status: "pending",
        timestamp: 1_700_000_000_000,
        rev: 1,
      });
      map.set("K", {
        id: "X",
        author: "user",
        type: "note",
        audience: "private",
        range: { from: 6, to: 11 },
        content: "a private note",
        status: "pending",
        timestamp: 1_700_000_500_000,
        rev: 1,
      });
      ydoc.getMap(Y_MAP_ANNOTATION_REPLIES).set("r-note", {
        id: "r-note",
        annotationId: "X",
        author: "user",
        text: "my private thought about the note",
        timestamp: 1_700_000_600_000,
      });
    });

    const parsed = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );

    expect(parsed.error).toBe(false);
    expect(JSON.stringify(parsed.data)).not.toContain("my private thought about the note");
    const ids = (parsed.data.annotations as Array<{ id: string }>).map((a) => a.id);
    expect(ids).toEqual(["X"]);
  });
});

/**
 * #1764 — the degradation verdict `refreshRange` produces has been computed
 * since ADR-032 and discarded by every MCP consumer. `tandem_getAnnotations`
 * now carries it as `anchor`, and ONLY on degradation: `updated` fires for
 * every annotation past any edit and `repaired` for the whole collection after
 * any reload, so emitting those would bury the one signal this exists for.
 */
describe("MCP tool integration — anchor degradation on tandem_getAnnotations (#1764)", () => {
  async function annotations(): Promise<Array<Record<string, unknown>>> {
    const parsed = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    expect(parsed.error).toBe(false);
    return parsed.data.annotations as Array<Record<string, unknown>>;
  }

  it("carries NO anchor key after a tandem_edit that merely shifts the anchors", async () => {
    setupDoc("anchor-updated", "Hello world test");
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 6, to: 11, text: "on world" },
    });

    // An edit before the annotation: the relRange survives and resolves to new
    // offsets, which is `updated` — the commonest outcome there is.
    await client.callTool({
      name: "tandem_edit",
      arguments: { from: 0, to: 5, newText: "Hi" },
    });

    const anns = await annotations();
    expect(anns).toHaveLength(1);
    expect(anns[0].anchor).toBeUndefined();
  });

  it("carries NO anchor key after a byte-exact content rebuild (repaired)", async () => {
    const ydoc = setupDoc("anchor-repaired", "Hello world test");
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 6, to: 11, text: "on world" },
    });

    rebuildIdentical(ydoc);

    const anns = await annotations();
    expect(anns).toHaveLength(1);
    expect(anns[0].anchor).toBeUndefined();
  });

  it('reports anchor: "degraded" on the one record whose anchors collapsed', async () => {
    const ydoc = setupDoc("anchor-degraded", "Hello world test");
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 0, to: 5, text: "on Hello" },
    });
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 6, to: 11, text: "on world" },
    });

    collapseWorld(ydoc);

    const anns = await annotations();
    expect(anns).toHaveLength(2);
    const byContent = new Map(anns.map((a) => [a.content as string, a]));
    expect(byContent.get("on world")?.anchor).toBe("degraded");
    expect(byContent.get("on world")?.range).toEqual({ from: 6, to: 11 });
    expect(byContent.get("on Hello")?.anchor).toBeUndefined();
  });
});

/**
 * #1823 item 4 — `tandem_exportAnnotations` carries the same `anchor` verdict
 * as `tandem_getAnnotations` (#1764): in the JSON (response and sidecar) and
 * as an `Anchor:` line in the markdown, for `degraded`/`failed` only. The
 * filters that run before serialization are unchanged, so a degraded record
 * the user keeps private, or Solo holds, is still absent.
 */
describe("MCP tool integration — anchor verdict on tandem_exportAnnotations (#1823)", () => {
  const TEXT = "Hello world test";

  /**
   * A raw record with a live `relRange` and a `textSnapshot` — the two things
   * the collapse arm needs to answer `degraded` rather than write a point.
   */
  function seed(
    ydoc: Y.Doc,
    key: string,
    from: number,
    to: number,
    extra: Record<string, unknown>,
  ): void {
    const anchored = rangeOf(from, to, ydoc);
    withInternal(ydoc, () =>
      ydoc.getMap(Y_MAP_ANNOTATIONS).set(key, {
        id: key,
        author: "claude",
        type: "comment",
        audience: "outbound",
        range: anchored.range,
        relRange: anchored.relRange,
        textSnapshot: TEXT.slice(from, to),
        content: `content ${key}`,
        status: "pending",
        timestamp: Date.now(),
        rev: 1,
        ...extra,
      }),
    );
  }

  async function exportJson(args: Record<string, unknown> = {}) {
    const parsed = parseResult(
      await client.callTool({
        name: "tandem_exportAnnotations",
        arguments: { format: "json", ...args },
      }),
    );
    expect(parsed.error).toBe(false);
    return parsed.data as {
      annotations: Array<Record<string, unknown>>;
      count: number;
      writtenPath?: string;
      heldFromExport?: number;
      privateExcluded?: number;
    };
  }

  async function exportMarkdown(args: Record<string, unknown> = {}) {
    const parsed = parseResult(
      await client.callTool({ name: "tandem_exportAnnotations", arguments: args }),
    );
    expect(parsed.error).toBe(false);
    return parsed.data as { markdown: string; writtenPath?: string };
  }

  it("carries anchor: degraded in the JSON response and the sidecar, only on that record", async () => {
    const docPath = uniqueDocPath("tandem-anchor");
    sidecarTempFiles.push(`${docPath}.annotations.json`);
    const ydoc = setupDocAtPath("export-anchor-json", TEXT, docPath);
    seed(ydoc, "on-hello", 0, 5, {});
    // `promotedAt` is the editor's own bookkeeping and never leaves it (#2461).
    seed(ydoc, "on-world", 6, 11, { promotedFrom: "note", promotedAt: 1_700_000_000_000 });
    collapseWorld(ydoc);

    const data = await exportJson({ writeToDisk: true });
    const onDisk = JSON.parse(await fs.readFile(data.writtenPath as string, "utf-8"));

    const lists: Array<[string, Array<Record<string, unknown>>]> = [
      ["response", data.annotations],
      ["sidecar", onDisk.annotations],
    ];
    for (const [where, list] of lists) {
      const byId = new Map(list.map((a) => [a.id, a]));
      expect(byId.get("on-world")?.anchor, where).toBe("degraded");
      expect(byId.get("on-world"), where).not.toHaveProperty("promotedAt");
      expect(byId.get("on-world")?.range, where).toEqual({ from: 6, to: 11 });
      expect(byId.get("on-hello"), where).not.toHaveProperty("anchor");
    }
  });

  it("writes one Anchor line, under the degraded item, in the markdown and its sidecar", async () => {
    const docPath = uniqueDocPath("tandem-anchor");
    sidecarTempFiles.push(`${docPath}.annotations.md`);
    const ydoc = setupDocAtPath("export-anchor-md", TEXT, docPath);
    seed(ydoc, "on-hello", 0, 5, {});
    seed(ydoc, "on-world", 6, 11, {});
    collapseWorld(ydoc);

    const { markdown, writtenPath } = await exportMarkdown({ writeToDisk: true });
    expect(await fs.readFile(writtenPath as string, "utf-8")).toBe(markdown);

    const lines = markdown.split("\n");
    const anchorLines = lines.filter((l) => l.includes("Anchor:"));
    expect(anchorLines).toHaveLength(1);
    expect(anchorLines[0]).toMatch(/^ {2}- Anchor: Degraded — /);
    const worldItem = lines.findIndex((l) => l.startsWith('- **"world"**'));
    expect(lines[worldItem + 2]).toBe(anchorLines[0]);
  });

  it("never echoes a stored anchor key as a verdict, in either tool", async () => {
    const ydoc = setupDoc("export-anchor-stray", TEXT);
    // Healthy records carrying a client-written `anchor`: a plausible value and
    // one outside getAnnotations' declared enum. `sanitizeAnnotation`'s
    // allowlist drops both on read; this pins that end to end, so adding
    // `anchor` to the allowlist turns it red.
    seed(ydoc, "stray-failed", 0, 5, { anchor: "failed" });
    seed(ydoc, "stray-bogus", 6, 11, { anchor: "bogus" });

    const data = await exportJson();
    expect(data.annotations).toHaveLength(2);
    for (const a of data.annotations) expect(a).not.toHaveProperty("anchor");

    const { markdown } = await exportMarkdown();
    expect(markdown).not.toContain("Anchor:");

    const got = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    expect(got.error).toBe(false);
    expect(got.data.annotations).toHaveLength(2);
    for (const a of got.data.annotations) expect(a).not.toHaveProperty("anchor");
  });

  it("keeps degraded private, note and Solo-held records out, and their replies", async () => {
    const docPath = uniqueDocPath("tandem-anchor");
    sidecarTempFiles.push(`${docPath}.annotations.json`, `${docPath}.annotations.md`);
    const ydoc = setupDocAtPath("export-anchor-privacy", TEXT, docPath);
    seed(ydoc, "claude-world", 6, 11, {});
    seed(ydoc, "note-world", 6, 11, { author: "user", type: "note", audience: "private" });
    seed(ydoc, "private-world", 6, 11, { author: "user", audience: "private" });
    seed(ydoc, "user-world", 6, 11, { author: "user" });
    withInternal(ydoc, () =>
      ydoc.getMap(Y_MAP_ANNOTATION_REPLIES).set("user-reply", {
        id: "user-reply",
        annotationId: "claude-world",
        author: "user",
        text: "held reply text",
        timestamp: Date.now(),
        rev: 1,
      }),
    );
    collapseWorld(ydoc);
    setMode("solo");

    const data = await exportJson({ writeToDisk: true });
    expect(data.annotations.map((a) => a.id)).toEqual(["claude-world"]);
    expect(data.annotations[0].anchor).toBe("degraded");
    expect(data.annotations[0].replies).toEqual([]);
    expect(data.heldFromExport).toBe(1);
    expect(data.privateExcluded).toBe(1);

    const { markdown } = await exportMarkdown({ writeToDisk: true });
    const sidecars = [
      await fs.readFile(`${docPath}.annotations.json`, "utf-8"),
      await fs.readFile(`${docPath}.annotations.md`, "utf-8"),
      markdown,
    ];
    for (const text of sidecars) {
      for (const hidden of [
        "content note-world",
        "content private-world",
        "content user-world",
        "held reply text",
      ]) {
        expect(text).not.toContain(hidden);
      }
    }
    expect(markdown.split("\n").filter((l) => l.includes("Anchor:"))).toHaveLength(1);
  });

  it("gives no anchor after a shifting edit (updated) or a byte-exact rebuild (repaired)", async () => {
    const ydoc = setupDoc("export-anchor-routine", TEXT);
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 6, to: 11, text: "on world" },
    });

    await client.callTool({ name: "tandem_edit", arguments: { from: 0, to: 5, newText: "Hi" } });
    const afterEdit = await exportJson();
    expect(afterEdit.annotations).toHaveLength(1);
    expect(afterEdit.annotations[0]).not.toHaveProperty("anchor");

    rebuildIdentical(ydoc);
    const afterRebuild = await exportJson();
    expect(afterRebuild.annotations).toHaveLength(1);
    expect(afterRebuild.annotations[0]).not.toHaveProperty("anchor");
    expect((await exportMarkdown()).markdown).not.toContain("Anchor:");
  });

  it("reads each record's own verdict when two stored records share an id", async () => {
    const ydoc = setupDoc("export-anchor-dup", TEXT);
    // A healthy comment, then a degraded NOTE stored under another key but
    // carrying the comment's id. An id-keyed verdict map would hand the
    // comment the note's verdict — one bit about a private note.
    seed(ydoc, "shared-id", 0, 5, {});
    seed(ydoc, "note-key", 6, 11, {
      id: "shared-id",
      author: "user",
      type: "note",
      audience: "private",
    });
    collapseWorld(ydoc);

    const data = await exportJson();
    expect(data.annotations.map((a) => a.id)).toEqual(["shared-id"]);
    expect(data.annotations[0].content).toBe("content shared-id");
    expect(data.annotations[0]).not.toHaveProperty("anchor");

    const got = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    expect(got.data.annotations).toHaveLength(1);
    expect(got.data.annotations[0]).not.toHaveProperty("anchor");
  });
});

/**
 * #1765 — `tandem_edit`'s cross-element branch merges the tail block into the
 * start block and then DELETES the emptied original. Yjs cannot move items, so
 * every RelativePosition anchored in that element dies, including annotations
 * entirely AFTER the edited range. The edit re-anchors those by arithmetic.
 *
 * Driven through the REGISTERED tool on purpose: `tests/server/document-edit.
 * test.ts` is a local `applyEdit` mirror that never calls `validateRange`,
 * `refreshRange` or `anchoredRange` and never touches `Y_MAP_ANNOTATIONS`, so a
 * spec added there would pass with none of this existing.
 */
describe("MCP tool integration — cross-block tandem_edit re-anchors the tail (#1765)", () => {
  // `populateYDoc` makes one top-level element per LINE, so this is four
  // elements and the flat text is the input verbatim (37 units):
  //   "Alpha beta gamma" 0..16 | "" 17 | "Delta epsilon zeta" 18..36 | "" 37
  const FIXTURE = "Alpha beta gamma\n\nDelta epsilon zeta\n";
  const ZETA_FROM = 32;
  const ZETA_TO = 36;

  async function annotationsOf(): Promise<Array<Record<string, unknown>>> {
    const parsed = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    expect(parsed.error).toBe(false);
    return parsed.data.annotations as Array<Record<string, unknown>>;
  }

  /**
   * The `range` of a record `annotationsOf` returned. (Named `annRange`, not
   * `rangeOf`: this file already imports a `rangeOf` from `ydoc-factory` that
   * builds an anchored range from two offsets, and shadowing it here broke
   * three call sites in this same describe.)
   *
   * `annotationsOf` deliberately types the wire payload as
   * `Record<string, unknown>` — it is JSON off an MCP call, and the specs above
   * assert `anns[0].range` whole against a literal, which needs no narrowing.
   * The two specs that slice `extractText` with its ends do, and reaching
   * through `unknown` for them is a TS2571 that `npm test` cannot see and only
   * `typecheck:tests` reports.
   */
  function annRange(ann: Record<string, unknown>): { from: number; to: number } {
    return ann.range as { from: number; to: number };
  }

  /** Count Y.Map writes to the annotations map while `fn` runs. */
  async function annotationWrites(ydoc: Y.Doc, fn: () => Promise<unknown>): Promise<number> {
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    let writes = 0;
    const observer = (event: Y.YMapEvent<unknown>) => {
      writes += event.keysChanged.size;
    };
    map.observe(observer);
    try {
      await fn();
    } finally {
      map.unobserve(observer);
    }
    return writes;
  }

  it("re-anchors an annotation that sat after the edited range", async () => {
    const ydoc = setupDoc("x-block-1", FIXTURE);
    expect(extractText(ydoc).slice(ZETA_FROM, ZETA_TO)).toBe("zeta");
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: ZETA_FROM, to: ZETA_TO, text: "on zeta" },
    });

    // The issue's headline: [6, 23) crosses the block boundary, so the tail
    // element — the one holding this annotation — is destroyed.
    const edit = parseResult(
      await client.callTool({
        name: "tandem_edit",
        arguments: { from: 6, to: 23, newText: "XX" },
      }),
    );
    expect(edit.error).toBe(false);
    expect(extractText(ydoc)).toBe("Alpha XX epsilon zeta\n");

    const anns = await annotationsOf();
    expect(anns).toHaveLength(1);
    // delta = 2 - 17 = -15, so {32,36} → {17,21}, which is "zeta" again.
    expect(anns[0].range).toEqual({ from: 17, to: 21 });
    expect(extractText(ydoc).slice(17, 21)).toBe("zeta");
    // A live anchor, not a degraded one: the record is healthy afterwards.
    expect(anns[0].anchor).toBeUndefined();
  });

  it("re-anchors a POINT annotation in the destroyed element", async () => {
    // Kills a missing `allowEmpty`: Word comment import emits point comments,
    // and `checkAgainstText` drops them without it.
    const ydoc = setupDoc("x-block-2", FIXTURE);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const point = anchoredRange(ydoc, off(30), off(30), undefined, { allowEmpty: true });
    if (!point.ok) throw new Error("point anchor fixture failed");
    createAnnotation(map, ydoc, "comment", point, "insertion marker");

    await client.callTool({
      name: "tandem_edit",
      arguments: { from: 6, to: 23, newText: "XX" },
    });

    const anns = await annotationsOf();
    expect(anns).toHaveLength(1);
    expect(anns[0].range).toEqual({ from: 15, to: 15 });
  });

  it("refuses to relocate an annotation SPANNING the join, leaving it degraded", async () => {
    // The second measured shape: partially overwritten, so there is no correct
    // destination and any placement would be a guess. It runs on past the
    // edit's end (to "epsilon"): a record wholly inside the replaced span is
    // auto-dismissed instead (the spec below), so it must keep some text here.
    const ydoc = setupDoc("x-block-3", FIXTURE);
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 11, to: 31, text: "spans the join" },
    });

    const writes = await annotationWrites(ydoc, () =>
      client.callTool({ name: "tandem_edit", arguments: { from: 6, to: 23, newText: "XX" } }),
    );
    expect(writes, "the intersecting record is not re-anchored").toBe(0);

    const anns = await annotationsOf();
    expect(anns).toHaveLength(1);
    expect(anns[0].anchor).toBe("degraded");
  });

  it("writes nothing on a SAME-BLOCK edit, with annotations present", async () => {
    const ydoc = setupDoc("x-block-4", FIXTURE);
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: ZETA_FROM, to: ZETA_TO, text: "on zeta" },
    });

    const writes = await annotationWrites(ydoc, () =>
      client.callTool({ name: "tandem_edit", arguments: { from: 0, to: 5, newText: "Aleph" } }),
    );
    expect(writes, "the same-block branch never enters the pass").toBe(0);

    // The experiment's control: the annotation still covers its original text.
    const anns = await annotationsOf();
    expect(extractText(ydoc).slice(annRange(anns[0]).from, annRange(anns[0]).to)).toBe("zeta");
  });

  it("relocates nothing inside the replaced span: Claude's own record there is dismissed", async () => {
    const ydoc = setupDoc("x-block-5", FIXTURE);
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: 11, to: 16, text: "on gamma" },
    });

    const writes = await annotationWrites(ydoc, () =>
      client.callTool({ name: "tandem_edit", arguments: { from: 6, to: 23, newText: "XX" } }),
    );
    // The #1765 remap refuses every candidate; the two writes are the
    // auto-dismiss of Claude's own record, whose whole text the edit removed,
    // and parking its flat range at a point (the old offsets hold other text).
    expect(writes, "only the auto-dismiss and its park write").toBe(2);
    const rec = ydoc.getMap(Y_MAP_ANNOTATIONS).values().next().value as Annotation;
    expect(rec.status).toBe("dismissed");
    expect(rec.dismissReason).toBe("text-deleted");
    expect(rec.range.from).toBe(rec.range.to);
  });

  it("leaves an annotation in an untouched later paragraph covering its own text", async () => {
    // The experiments' second control. Five elements:
    //   "One alpha" 0..9 | "" 10 | "Two beta" 11..19 | "" 20 | "Three gamma" 21..32
    const ydoc = setupDoc("x-block-6", "One alpha\n\nTwo beta\n\nThree gamma\n");
    const flat = extractText(ydoc);
    const target = flat.indexOf("gamma");
    await client.callTool({
      name: "tandem_comment",
      arguments: { from: target, to: target + 5, text: "on gamma" },
    });

    await client.callTool({
      name: "tandem_edit",
      arguments: { from: 4, to: 15, newText: "Z" },
    });

    const anns = await annotationsOf();
    expect(anns).toHaveLength(1);
    expect(extractText(ydoc).slice(annRange(anns[0]).from, annRange(anns[0]).to)).toBe("gamma");
  });

  it("VERIFIES the destination and refuses a contradicting one", async () => {
    // Nothing else reaches the `snapshotContradicts` fail-safe: the specs above
    // have matching destinations, the spanning one is refused by the arithmetic,
    // and the two zero-write ones never enter the branch. Without this an
    // implementation that omits the check entirely is green.
    const ydoc = setupDoc("x-block-7", FIXTURE);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const anchored = rangeOf(ZETA_FROM, ZETA_TO, ydoc);
    const id = createAnnotation(map, ydoc, "comment", anchored, "stale snapshot", {
      // A snapshot from before an earlier in-range change: it matches neither
      // the stored offsets nor the remapped destination.
      textSnapshot: "WRONG",
    });

    const writes = await annotationWrites(ydoc, () =>
      client.callTool({ name: "tandem_edit", arguments: { from: 6, to: 23, newText: "XX" } }),
    );
    expect(writes, "the destination check refuses the write").toBe(0);
    expect((map.get(id) as Annotation).range).toEqual({ from: ZETA_FROM, to: ZETA_TO });

    const anns = await annotationsOf();
    expect(anns[0].anchor).toBe("degraded");
  });
});

describe("indeterminate-mode hold fails closed on a non-boolean reply marker (#2481)", () => {
  // Replies are never sanitized on the way to the pull surfaces, so a marker
  // stored as anything but literally `false` or absent must hold. Every
  // first-party writer stamps a real `true`; these shapes arrive from a stale
  // tab, a session restore or a hand-edited store. No `setMode` call anywhere
  // here: `beforeEach` deletes the mode key, so the mode is indeterminate.
  const HELD_MARKERS: Array<[string, unknown]> = [
    ["r_held_true", true],
    ["r_held_string", "true"],
    ["r_held_one", 1],
    ["r_held_null", null],
    ["r_held_string_false", "false"],
  ];
  const VISIBLE: Array<[string, unknown]> = [
    ["r_vis_false", false],
    ["r_vis_absent", undefined],
  ];
  const heldIds = HELD_MARKERS.map(([id]) => id);
  const visibleIds = VISIBLE.map(([id]) => id).sort();

  function seedThread(docId: string) {
    const ydoc = setupDoc(docId, "Hello world test content");
    withInternal(ydoc, () => {
      ydoc.getMap(Y_MAP_ANNOTATIONS).set("c_parent", {
        id: "c_parent",
        author: "claude",
        type: "comment",
        audience: "outbound",
        range: { from: 0, to: 5 },
        content: "Claude's comment",
        status: "pending",
        timestamp: 1,
        rev: 1,
      });
      const replies = ydoc.getMap(Y_MAP_ANNOTATION_REPLIES);
      let t = 2;
      for (const [rid, marker] of [...HELD_MARKERS, ...VISIBLE]) {
        replies.set(rid, {
          id: rid,
          annotationId: "c_parent",
          author: "user",
          text: `text of ${rid}`,
          timestamp: t++,
          rev: 1,
          ...(marker === undefined ? {} : { heldInSolo: marker }),
        });
      }
    });
  }

  it("tandem_getAnnotations withholds every marked reply and surfaces the unmarked ones", async () => {
    seedThread("ind-hold-get");
    const result = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    expect(result.error).toBe(false);
    const parent = result.data.annotations.find((a: Annotation) => a.id === "c_parent");
    const ids = (parent.replies as Array<{ id: string }>).map((r) => r.id).sort();
    expect(ids).toEqual(visibleIds);
  });

  it("tandem_exportAnnotations withholds every marked reply", async () => {
    seedThread("ind-hold-export");
    const parsed = parseResult(
      await client.callTool({ name: "tandem_exportAnnotations", arguments: { format: "json" } }),
    );
    expect(parsed.error).toBe(false);
    const text = JSON.stringify(parsed.data);
    for (const id of heldIds) expect(text).not.toContain(`text of ${id}`);
    for (const id of visibleIds) expect(text).toContain(`text of ${id}`);
  });

  it("tandem_checkInbox withholds every marked reply", async () => {
    seedThread("ind-hold-inbox");
    const parsed = parseResult(await client.callTool({ name: "tandem_checkInbox", arguments: {} }));
    expect(parsed.error).toBe(false);
    const ids = (parsed.data.userReplies as Array<{ id: string }>).map((r) => r.id).sort();
    expect(ids).toEqual(visibleIds);
  });

  it("tandem_getAnnotations withholds a user comment whose marker is non-boolean", async () => {
    const ydoc = setupDoc("ind-hold-ann", "Hello world test content");
    withInternal(ydoc, () => {
      const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
      const rows: Array<[string, unknown]> = [
        ["u_string", "true"],
        ["u_one", 1],
        ["u_null", null],
        ["u_false", false],
        ["u_absent", undefined],
      ];
      for (const [id, marker] of rows) {
        map.set(id, {
          id,
          author: "user",
          type: "comment",
          audience: "outbound",
          range: { from: 0, to: 5 },
          content: `content ${id}`,
          status: "pending",
          timestamp: 1,
          rev: 1,
          ...(marker === undefined ? {} : { heldInSolo: marker }),
        });
      }
    });
    const result = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );
    expect(result.error).toBe(false);
    const ids = result.data.annotations.map((a: Annotation) => a.id).sort();
    expect(ids).toEqual(["u_absent", "u_false"]);
  });
});
