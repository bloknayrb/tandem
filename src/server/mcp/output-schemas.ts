/**
 * MCP `outputSchema` declarations for data-returning tools (#1080).
 *
 * These zod raw shapes describe the `data` payload that the tool also emits as
 * `structuredContent`, so typed non-Claude MCP clients can validate responses
 * end-to-end. The text content keeps the legacy `{ error: false, data }`
 * envelope — structured content is additive and carries the exact same object.
 *
 * INVARIANT (ADR-027): no schema here may declare a field that could carry
 * user-private note content. Notes are filtered out before serialization
 * (`tandem_getAnnotations` excludes `type: "note"`; `tandem_checkInbox`
 * buckets only surface user comments and Claude annotations), so the
 * annotation `type` enums below deliberately omit `"note"` — if a note ever
 * reached these payloads, schema validation would fail loudly (fail-closed)
 * instead of leaking. `directedAt` is likewise absent: it is deprecated and
 * stripped on read by `sanitizeAnnotation`.
 *
 * Keep these shapes in lockstep with the handler payloads — unit tests in
 * `tests/server/mcp-output-schemas.test.ts` validate emitted structuredContent
 * against strict versions of these schemas.
 */

import { z } from "zod";
import { PUBLISHED_DISPLAY_KINDS } from "../../shared/ownership-published.js";
import { ANCHOR_VERDICTS } from "../../shared/positions/index.js";
import {
  AnnotationStatusSchema,
  AuthorSchema,
  HighlightColorSchema,
  TandemModeSchema,
} from "../../shared/types.js";
import {
  CAUSE_FIELD_DESCRIPTION,
  CHANGE_CAUSE_FACTS,
  CHANGE_FIELD_DESCRIPTION,
  CHANGED_FIELD_DESCRIPTION,
  NOT_YOURS_FIELD_DESCRIPTION,
} from "../sessions/ownership-refusal.js";

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

/** Flat-offset range (includes heading prefixes and \n separators). */
const FlatRangeSchema = z.object({
  from: z.number().describe("Flat text offset (inclusive)"),
  to: z.number().describe("Flat text offset (exclusive)"),
});

/**
 * CRDT-anchored range. The rel positions are opaque serialized Y.js values.
 *
 * `.optional()` is explicit because zod 4 no longer treats a bare `z.unknown()`
 * as key-optional: without it both keys land in the advertised `required`. The
 * server-side `safeParse` would reject a MISSING key too, but it accepts a key
 * present as `undefined`, which `JSON.stringify` then drops, so a record the
 * inbox's malformed-record filter lets through would fail the whole tool call
 * in the client. zod 3 left them out of `required`; this keeps that contract.
 */
const RelativeRangeSchema = z.object({
  fromRel: z.unknown().optional().describe("Opaque serialized Y.js RelativePosition"),
  toRel: z.unknown().optional().describe("Opaque serialized Y.js RelativePosition"),
});

/** Annotation types that may ever reach Claude-facing payloads (ADR-027: never "note"). */
const VisibleAnnotationTypeSchema = z
  .enum(["highlight", "comment"])
  .describe('User-private notes are never surfaced, so "note" cannot appear here.');

/** Sanitized annotation shape shared by tandem_getAnnotations and tandem_checkInbox. */
const annotationBaseShape = {
  id: z.string(),
  author: AuthorSchema,
  type: VisibleAnnotationTypeSchema,
  range: FlatRangeSchema,
  relRange: RelativeRangeSchema.optional(),
  content: z.string(),
  status: AnnotationStatusSchema,
  timestamp: z.number(),
  textSnapshot: z
    .string()
    .optional()
    .describe(
      "Document text at creation time, capped at 200 chars. Check textSnapshotTruncated before treating it as the annotation's full text.",
    ),
  // Declared, not merely tolerated (#1486). The schemas are not `.strict()` so
  // an undeclared field survives at runtime, but Claude is told to pass
  // `textSnapshot` back as a range guard on `tandem_edit` — and a truncated one
  // resolves to `match + 200`, editing a 200-character span where the
  // annotation covers far more. Without this field there is no way for a caller
  // to tell a capped snapshot from a genuinely 200-character one.
  textSnapshotTruncated: z
    .boolean()
    .optional()
    .describe(
      "True when textSnapshot is only the first 200 chars of the annotated text. Do not pass a truncated snapshot back as a range guard — it will resolve to a shorter range than the annotation covers.",
    ),
  // Undo's structural record (#1486). Declared for the same reason as the flag
  // above — it is part of what a reader gets back, and a caller reasoning about
  // `textSnapshot` needs to know that some of its newlines are structure.
  textSnapshotBreaks: z
    .array(z.object({ at: z.number(), kind: z.enum(["block", "block-opaque", "hard"]) }))
    .optional()
    .describe(
      "Which newlines in textSnapshot were structure: 'block' a boundary between blocks, 'hard' a hard break. A newline not listed is a literal newline (a soft wrap). Offsets are relative to textSnapshot.",
    ),
  editedAt: z.number().optional(),
  rev: z.number().optional().describe("Durable-store last-writer-wins counter"),
  // #1770. Declared, not merely tolerated — same rule as the two flags above.
  resolvedBy: z
    .enum(["user", "claude"])
    .optional()
    .describe("Who resolved this record; absent means the user"),
  // Declared, like `resolvedBy`: the sanitize allowlist carries it to every read.
  dismissReason: z
    .enum(["text-deleted"])
    .optional()
    .describe(
      "Set while dismissed automatically: 'text-deleted' means the annotated text was deleted",
    ),
  // #2360. Declared because the sanitize allowlist carries them to every read.
  acceptedReplyId: z
    .string()
    .optional()
    .describe("Set while accepted: the reply whose replacement was applied"),
  priorSuggestedText: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Set while accepted via a reply: this record's own suggestedText before (null: none)",
    ),
  audience: z.enum(["private", "outbound"]),
  promotedFrom: z.literal("note").optional(),
  importSource: z
    .object({
      author: z.string(),
      file: z.string(),
      commentId: z.string().optional().describe("Source comment id (round-trip identity on save)"),
    })
    .optional()
    .describe("Original author/file for an imported comment"),
  color: HighlightColorSchema.optional().describe("Highlight annotations only"),
  suggestedText: z.string().optional().describe("Replacement proposal (comment annotations only)"),
};

/**
 * Reply surfaced to Claude. `import`-authored and `private` replies are
 * stripped by `channelVisibleReplies` before serialization (ADR-027/#1000),
 * so the author enum here omits "import".
 */
const visibleReplyShape = {
  id: z.string(),
  annotationId: z.string(),
  author: z.enum(["user", "claude"]),
  text: z.string(),
  timestamp: z.number(),
  editedAt: z.number().optional(),
  rev: z.number().optional(),
  // #1626. Declared so Claude can read back the proposal it wrote. Since #2465
  // `tandem_getAnnotations` strips every undeclared key from the reply before
  // sending it, so an undeclared field is silently dropped rather than turning
  // `mcp-output-schemas.test.ts` red; `pull-tools-declared-shape.test.ts`
  // (G2, G5) is the guard on what this tool sends. Privacy is
  // unchanged: this is Claude's own text on a Claude-authored reply, and
  // `channelVisibleReplies` does the filtering as before.
  suggestedText: z
    .string()
    .optional()
    .describe(
      "Replacement proposal carried by a Claude-authored reply, over the parent annotation's range",
    ),
};
const VisibleReplySchema = z.object(visibleReplyShape);

/**
 * `tandem_getAnnotations`' local-model mark (#1123, ADR-039 item 31, F1).
 * Declared on that tool's annotation and reply items only — never on
 * `annotationBaseShape`, which the inbox shares — and only on a registration
 * made with local-period records honoured (`honourLocalPeriodRecords()`, off
 * while `BYO_MODELS_ENABLED` is), so a dark server's `tools/list` and output
 * are unchanged. Derived per call from the record's `agentIdentity` stamp AND
 * `author: "claude"`; the stamp itself stays undeclared (and so stripped): a
 * declared object would let a malformed stamp fail the whole call, and its
 * `displayName` is free text Claude does not need.
 */
const byLocalModelShape = {
  byLocalModel: z
    .literal(true)
    .optional()
    .describe(
      "Present when the user's local model wrote this record, not you. A hint, not proof: anything that can write to the editor can add or remove it",
    ),
};

// ---------------------------------------------------------------------------
// tandem_status
// ---------------------------------------------------------------------------

const openDocumentEntry = z.object({
  documentId: z.string(),
  filePath: z.string(),
  format: z.string(),
  readOnly: z.boolean(),
});

/**
 * #1733: who last wrote the CTRL_ROOM mode key, and what the key read at that
 * moment. `client` carries an opaque per-connection tag; `server` the origin tag
 * of the helper that wrote it; `restore` means the value arrived with the
 * ctrl-session replay; `unknown` is anything else. `null` before any write has
 * been observed.
 *
 * The SDK hard-validates structured output, so this must admit every arm of the
 * union — hence one flat object with the two discriminating fields optional.
 */
export const modeProvenanceSchema = z
  .object({
    source: z.enum(["client", "server", "restore", "unknown"]),
    at: z.number(),
    value: z.enum(["solo", "tandem", "indeterminate"]),
    connection: z.string().optional(),
    origin: z.string().optional(),
  })
  .nullable();

/** Read mode returns the editor summary fields; write mode echoes `status` (+ optional `warning`). */
export const statusOutputShape = {
  // Write mode (text param passed)
  status: z.string().optional().describe("Echo of the status text just set (write mode only)"),
  warning: z
    .string()
    .optional()
    .describe("Write mode: set when no document is open so the status was not broadcast"),
  // Read mode (no text param)
  running: z.boolean().optional().describe("Read mode: always true when the server responds"),
  mode: TandemModeSchema.optional().describe('Read mode: "solo" (hold annotations) or "tandem"'),
  modeProvenance: modeProvenanceSchema
    .optional()
    .describe("Read mode: who last wrote the mode key, when, and what it read then"),
  storeReadOnly: z.boolean().optional(),
  activeDocument: openDocumentEntry.omit({ readOnly: true }).nullable().optional(),
  openDocuments: z.array(openDocumentEntry).optional(),
  documentCount: z.number().optional(),
  wakeUrl: z
    .string()
    .optional()
    .describe(
      "Read mode: live ws:// URL of the wake stream, absent when no wake transport is running",
    ),
};

/**
 * What read-mode `tandem_status` adds on a server with ownership on (#2358,
 * ownership design §5.7). Spread into the status schema only there, so a dark
 * server's `tools/list` carries no ownership field.
 */
export const statusOwnershipShape = {
  warning: z
    .string()
    .optional()
    .describe(
      "Write mode: set when the status was not broadcast (no document open), or when a focus was not applied because another session holds the document",
    ),
  owner: z
    .object({
      label: z.string().describe("This session's label, e.g. owner-k7qx"),
      displayKind: z.enum(PUBLISHED_DISPLAY_KINDS),
      holding: z.array(z.string()).describe("Ids of the documents this session holds"),
    })
    .optional()
    .describe("Read mode: which session this is and the documents it holds"),
};

/**
 * A document's owner label on `tandem_getAnnotations` and
 * `tandem_listDocuments` (#2358 PR 5c; ownership design §5.7): the editor's
 * published `owner` (label, display kind, kind) plus `you`. Spread into those
 * tools' schemas only on a server with ownership on, so a dark server's
 * `tools/list` carries no `owner` field (`tandem_switchDocument` sends the
 * same label in its text result and declares no schema). Optional, so a
 * server registered flag-on and called after a test turns the flag off still
 * answers within its schema; flag on it is always sent, null when nobody
 * holds the document.
 */
const OwnerLabelSchema = z
  .object({
    label: z.string().describe("The holding session's label, e.g. owner-k7qx"),
    displayKind: z.enum(PUBLISHED_DISPLAY_KINDS),
    kind: z
      .enum(["default", "claimed", "opened", "assigned"])
      .describe(
        "How it holds the document: default (Tandem's Claude, by the default rule or its own pickup), claimed (another session picked it up by a poll, a write or a chat reply or post while nobody held it), opened (by tandem_open), assigned (by the user)",
      ),
    you: z.boolean().describe("Whether the holder is this session"),
  })
  .nullable()
  .optional()
  .describe(
    "Which session holds this document; null when nobody does (a session the user released it from still needs tandem_open before writing)",
  );

/** What `tandem_getAnnotations` adds with ownership on (#2358 PR 5c). */
export const getAnnotationsOwnershipShape = { owner: OwnerLabelSchema };

// ---------------------------------------------------------------------------
// tandem_getTextContent
// ---------------------------------------------------------------------------

export const getTextContentOutputShape = {
  text: z.string().describe("Plain text with heading prefixes; offsets match annotation ranges"),
  filePath: z.string(),
  documentId: z.string().optional().describe("Present on full-document reads"),
  section: z.string().optional().describe("Present on section reads (echoes the section param)"),
};

// ---------------------------------------------------------------------------
// tandem_getAnnotations
// ---------------------------------------------------------------------------

function annotationWithRepliesSchemaFor(localModelMark: boolean) {
  return z.object({
    ...annotationBaseShape,
    ...(localModelMark ? byLocalModelShape : {}),
    // #1764. Declared on THIS schema only — `annotationBaseShape` is shared with
    // `tandem_checkInbox`, which surfaces a different population and must not
    // grow the field. The enum is `ANCHOR_VERDICTS`, the two DEGRADATION
    // verdicts (see there for why the other kinds stay out).
    anchor: z
      .enum(ANCHOR_VERDICTS)
      .optional()
      .describe(
        'Present only when this annotation\'s CRDT anchor is untrustworthy. "degraded": the anchor no longer describes this text; the range shown is the last one the server trusted. "failed": the anchor resolved inverted, so its position cannot be trusted; the range shown is the last one stored and may be wrong. Absent on every healthy refresh.',
      ),
    replies: z.array(
      localModelMark
        ? z.object({ ...visibleReplyShape, ...byLocalModelShape })
        : VisibleReplySchema,
    ),
  });
}

/**
 * `tandem_getAnnotations`' output shape for one registration: with
 * `localModelMark`, annotation and reply items also declare `byLocalModel`.
 * The registration advertises and strip-parses this same object, so the two
 * cannot differ (a mismatch would strip the lit field).
 */
export function getAnnotationsOutputShapeFor(localModelMark: boolean) {
  return {
    ...getAnnotationsOutputShape,
    annotations: z.array(annotationWithRepliesSchemaFor(localModelMark)),
  };
}

export const getAnnotationsOutputShape = {
  annotations: z.array(annotationWithRepliesSchemaFor(false)),
  count: z.number(),
  notesExcluded: z
    .number()
    .optional()
    .describe("How many user-private notes were filtered out; omitted when zero"),
  privateExcluded: z
    .number()
    .optional()
    .describe(
      "How many non-note records were filtered out because the user has not shared them — user highlights included; omitted when zero",
    ),
};

// ---------------------------------------------------------------------------
// tandem_checkInbox
// ---------------------------------------------------------------------------

/**
 * Shared by the userActions and userReplies buckets. Advisory in BOTH
 * directions — see `wasEmittedViaChannel`. Deliberately not a suppression: see
 * `processUnsurfacedInboxAnnotations`.
 */
const alreadyPushedField = z
  .literal(true)
  .optional()
  .describe(
    "This item was also emitted as a real-time channel event. A hint that you may have already responded — never proof. The server cannot confirm you received it, and the flag is dropped when the event leaves the channel buffer, so its absence is not evidence the item wasn't pushed.",
  );

/** Every item in the three checkInbox buckets carries the document it belongs to (#2187). */
const inboxItemDocumentIdField = z
  .string()
  .describe(
    "The document this item belongs to. A default poll covers every open document, so pass it when acting on the item (#2187)",
  );

/**
 * The per-bucket item schemas are EXPORTED because `tandem_checkInbox` admits
 * each item against its bucket's schema before stamping it delivered (PR #2225
 * review): the SDK validates the WHOLE response with these same schemas, so one
 * malformed client-written record used to fail every item in the poll — after
 * the ledgers had already been stamped.
 */
export const userActionSchema = z.object({
  ...annotationBaseShape,
  author: z.literal("user"),
  type: z.literal("comment"),
  textSnippet: z.string().describe("Current document text at the annotation range (≤100 chars)"),
  documentId: inboxItemDocumentIdField,
  edited: z.literal(true).optional().describe("Set when re-surfaced after a user edit"),
  alreadyPushed: alreadyPushedField,
});

export const userResponseSchema = z.object({
  ...annotationBaseShape,
  author: z.literal("claude"),
  status: z.enum(["accepted", "dismissed"]),
  textSnippet: z.string(),
  documentId: inboxItemDocumentIdField,
});

export const inboxChatMessageSchema = z.object({
  id: z.string(),
  text: z.string(),
  timestamp: z.number(),
  documentId: z.string().optional(),
  anchor: z
    .object({ from: z.number(), to: z.number(), textSnapshot: z.string() })
    .optional()
    .describe("Text selection the user attached to this message"),
  replyTo: z.string().optional(),
});

// WS-A2: user replies surfaced via checkInbox (the pull-release path for a
// reply held in Solo). `author` is always "user" — Claude's own replies and
// private/note-thread replies are filtered out (ADR-027, via channelVisibleReplies).
export const inboxUserReplySchema = z.object({
  id: z.string(),
  annotationId: z.string(),
  author: z.literal("user"),
  text: z.string(),
  timestamp: z.number(),
  textSnippet: z.string().describe("Parent comment's anchored text (≤100 chars)"),
  documentId: inboxItemDocumentIdField,
  alreadyPushed: alreadyPushedField,
});

export const checkInboxOutputShape = {
  summary: z.string(),
  hasNew: z.boolean(),
  mode: TandemModeSchema,
  modeProvenance: modeProvenanceSchema.describe(
    "Who last wrote the mode key, when, and what it read then; null before any write is observed",
  ),
  storeReadOnly: z.boolean(),
  userActions: z.array(userActionSchema).describe("New/edited user comments awaiting Claude"),
  userResponses: z
    .array(userResponseSchema)
    .describe(
      "The USER's accept/dismiss decisions on Claude's annotations; Claude's own resolves never appear",
    ),
  userReplies: z
    .array(inboxUserReplySchema)
    .describe("New user replies on comment threads (held in Solo, released on flip to Tandem)"),
  chatMessages: z.array(inboxChatMessageSchema),
  cursor: z
    .string()
    .describe(
      'Pass this back unchanged as `cursor` on your next poll: it acknowledges this response. "start" when this poll passed no cursor',
    ),
  activity: z.object({
    documentId: z
      .string()
      .nullable()
      .describe(
        "The document this activity describes: the named one, or on a default poll the active one. Null only when none is active (or a named document is not open); when that document could not be read it is still named and the other fields are empty. The item buckets may come from other documents",
      ),
    isTyping: z.boolean(),
    cursor: z.number().nullable(),
    lastEdit: z.number().nullable(),
    selectedText: z
      .string()
      .nullable()
      .describe(
        "The most recent non-empty selection in the editor for this document, including one made by clicking an annotation card or chat anchor (≤100 chars). While this document is the active editor tab, it is cleared when the selection collapses, including by a remote edit that deletes it; not cleared when focus leaves the editor, so not necessarily what the user is looking at now. It is null when the text at the recorded offsets is no longer the text the user selected — for instance after an edit to a document no editor is showing (a background tab, or no browser open), or an edit that rewrites the selection without changing its length — rather than whatever now sits there.",
      ),
    selectionAt: z
      .number()
      .nullable()
      .describe(
        "Epoch ms when the user last made this selection; null when selectedText is null. While this document is the active editor tab, a remote edit that shifts the selected span or changes its length updates from/to and selectedText without re-stamping the time.",
      ),
  }),
};

/** The cause words, from the facts table (so the enum and the facts cannot drift apart). */
const CHANGE_CAUSE_WORDS = Object.keys(CHANGE_CAUSE_FACTS) as [
  keyof typeof CHANGE_CAUSE_FACTS,
  ...Array<keyof typeof CHANGE_CAUSE_FACTS>,
];

/**
 * What `tandem_checkInbox` adds on a server with ownership on (#2358 scope
 * PR and change-notice PR; ownership design §6.6: `holding`, `notYours` and
 * `changed`, each always present inside it). Spread into the inbox schema only when the tool is
 * registered flag-on, so a dark server's `tools/list` carries no ownership
 * field. Optional, so a server registered flag-on and polled after a test
 * turns the flag off still answers within its schema.
 */
export const checkInboxOwnershipShape = {
  ownership: z
    .object({
      holding: z
        .array(z.string())
        .describe(
          "Ids of the documents this session holds after this poll. A poll that returns you items on a document nobody holds makes it yours",
        ),
      notYours: z.array(z.string()).describe(NOT_YOURS_FIELD_DESCRIPTION),
      changed: z
        .array(
          z.object({
            documentId: z.string().describe("The document's id"),
            change: z.enum(["gained", "lost"]).describe(CHANGE_FIELD_DESCRIPTION),
            cause: z.enum(CHANGE_CAUSE_WORDS).describe(CAUSE_FIELD_DESCRIPTION),
          }),
        )
        .describe(CHANGED_FIELD_DESCRIPTION),
    })
    .optional()
    .describe("Which open documents are yours to answer"),
};

/**
 * What `tandem_checkInbox` adds on a server with local models on (#1123 A2,
 * R1.2): the machine-readable twin of the local period's status line. Spread
 * into the inbox schema only when the tool is registered with
 * `BYO_MODELS_ENABLED` on, so a dark server's `tools/list` carries no such
 * field. Present (and `true`) only while a local model answers Tandem chat.
 */
export const checkInboxLocalPeriodShape = {
  localModelAnswersChat: z
    .literal(true)
    .optional()
    .describe(
      "Present while Tandem chat is set to be answered by a local model: nothing in Tandem is handed to you meanwhile. Finish the step you are on and take no new work from Tandem; you do not need to wait, and a later poll will no longer carry this field once chat is answered by Claude again",
    ),
};

// ---------------------------------------------------------------------------
// tandem_listDocuments
// ---------------------------------------------------------------------------

const listedDocumentShape = {
  id: z.string(),
  filePath: z.string(),
  fileName: z.string(),
  format: z.string(),
  readOnly: z.boolean(),
  source: z.enum(["file", "upload"]),
  isActive: z.boolean(),
};

export const listDocumentsOutputShape = {
  documents: z.array(z.object(listedDocumentShape)),
  activeDocumentId: z.string().nullable(),
  count: z.number(),
};

/**
 * `tandem_listDocuments`' shape with ownership on (#2358 PR 5c): each listed
 * document also declares `owner`. Used only at a flag-on registration.
 */
export const listDocumentsOwnershipOutputShape = {
  ...listDocumentsOutputShape,
  documents: z.array(z.object({ ...listedDocumentShape, owner: OwnerLabelSchema })),
};

// ---------------------------------------------------------------------------
// tandem_search
// ---------------------------------------------------------------------------

export const searchOutputShape = {
  matches: z.array(z.object({ from: z.number(), to: z.number(), text: z.string() })),
  /**
   * How many matches were ACTUALLY RETURNED. With `truncated` set this is a
   * floor, not the document's true total — and on the regex path it is timing
   * dependent, because the worker's deadline is a wall-clock budget (#1795).
   */
  count: z.number(),
  /** Set only when the result is partial; never emitted as `undefined`. */
  truncated: z.boolean().optional(),
  /** Why it is partial: the 10,000-match cap, or the search deadline. */
  reason: z.enum(["cap", "timeout"]).optional(),
};

// ---------------------------------------------------------------------------
// tandem_diagnostics (#1174 gap #2)
// ---------------------------------------------------------------------------

/**
 * One `tandem doctor` check result. Mirrors `DoctorResult` in `cli/doctor.ts`
 * except its `details`, which is CLI-only: only `runDoctorCli` fills it (the
 * set-aside annotation file names, #1980), so it is deliberately absent here.
 * `data` is a free-form per-check detail bag (ports, paths, PIDs) — surfaced
 * only over the loopback-gated MCP transport, same posture as /api/diagnostics.
 */
const doctorResultSchema = z.object({
  check: z.string(),
  status: z.enum(["pass", "warn", "fail"]),
  message: z.string(),
  fix: z.string().optional().describe("Suggested remediation when the check did not pass"),
  data: z.record(z.string(), z.unknown()).optional().describe("Per-check detail bag"),
});

/**
 * The filtered `DoctorReport` (cwd-dependent checks dropped) plus the runtime
 * environment fields the /api/diagnostics route also returns. Keep in lockstep
 * with the handler payload in `diagnostics.ts`.
 */
export const diagnosticsOutputShape = {
  ok: z.boolean().describe("True when no checks failed"),
  crashed: z.boolean().describe("True if the diagnostic collector itself threw"),
  failures: z.number(),
  warnings: z.number(),
  summary: z.string().describe("One-line human-readable summary"),
  error: z.string().nullable().describe("Collector-level error message, or null"),
  results: z.array(doctorResultSchema),
  version: z.string().describe("Running Tandem version"),
  transport: z.enum(["http", "stdio"]).describe("Transport this MCP server is serving"),
  platform: z.string().describe("process.platform"),
  arch: z.string().describe("process.arch"),
  nodeVersion: z.string().describe("process.version"),
  tauriSidecar: z.boolean().describe("True when running as the Tauri desktop sidecar"),
  // Host facts from `collectHostInfo()` (host-info.ts). Every one is OPTIONAL
  // by necessity, not politeness: `os.cpus()` returns [] under some
  // cgroup-restricted containers and `os.version()` can throw, so a required
  // key here would fail structured-output validation on exactly those hosts.
  osRelease: z.string().optional().describe("os.release() — e.g. '10.0.26100'"),
  osVersion: z.string().optional().describe("os.version() — e.g. 'Windows 11 Pro'"),
  cpuModel: z.string().optional().describe("First CPU's model string"),
  cpuCount: z.number().optional().describe("Logical CPU count"),
  totalMemoryMb: z.number().optional().describe("Total physical memory, MiB"),
  freeMemoryMb: z.number().optional().describe("Free physical memory, MiB"),
};
