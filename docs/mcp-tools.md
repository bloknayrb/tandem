---
tags: [audience/contributor, audience/ai-setup, topic/mcp, reference]
aliases: [MCP tool reference, MCP tools, Tool reference]
---

# MCP Tool Reference

[Home](README.md) › [Connecting an AI](maps/connecting-ai.md)

These tools are exposed over the MCP protocol. **Claude Code is Tandem's default and most-tested client** ([ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration)), but the tools are available to any MCP-capable client connecting to `http://127.0.0.1:3479/mcp`.

Tandem registers 30 tools in source (28 active, 2 shipped dark); a release exposes 28 over MCP HTTP. The two dark tools, `tandem_applyChanges` and `tandem_convertToMarkdown`, are `.docx`-only and are registered only when `.docx` is enabled ([ADR-053](decisions.md#adr-053-docx-ships-dark)). 

**`.docx` ships dark.** A release refuses `.docx` files, so every `.docx` behaviour described below (Word comment import and export, `allowImageLoss`, the `.docx` sidecar backup, the error codes only the two dark tools return) is reachable only in a build with `.docx` enabled. It stays documented so the re-enable starts from an accurate reference.

The [channel shim](glossary.md#channel-shim) also exposes `tandem_reply` for real-time push contexts — the shim itself is a Claude-specific stdio transport on top of the MCP contract; other MCP clients discover the HTTP transport automatically and subscribe to `/api/events` directly for the same real-time stream. All tools use [flat text offsets](glossary.md#flat-offsets) for positions, counted in **UTF-16 code units** rather than characters — use `tandem_resolveRange` to get safe offsets from text patterns.

## Contents

- [Response Format](#response-format), including [structured output](#structured-output-outputschema--structuredcontent), [tool annotations](#tool-annotations-readonlyhint--idempotenthint) and [error codes](#error-codes)
- [Coordinate System](#coordinate-system)
- [Multi-Document Support](#multi-document-support)
- [Document Tools](#document-tools): `tandem_open`, `tandem_scratchpad`, `tandem_getTextContent`, `tandem_getOutline`, `tandem_edit`, `tandem_appendContent`, `tandem_editList`, `tandem_save`, `tandem_status`, `tandem_close`, `tandem_rename`, `tandem_listDocuments`, `tandem_switchDocument`, `tandem_convertToMarkdown`
- [Annotation Tools](#annotation-tools): `tandem_comment`, `tandem_getAnnotations`, `tandem_resolveAnnotation`, `tandem_removeAnnotation`, `tandem_editAnnotation`, `tandem_annotationReply`, `tandem_exportAnnotations`
- [Apply Tools](#apply-tools): `tandem_applyChanges`, `tandem_restoreBackup`
- [Navigation Tools](#navigation-tools): `tandem_search`, `tandem_resolveRange`, `tandem_getContext`
- [Awareness Tools](#awareness-tools): `tandem_getActivity`, `tandem_checkInbox`, `tandem_reply`
- [Diagnostics Tools](#diagnostics-tools): `tandem_diagnostics`
- [HTTP API](#http-api), starting from its [route index](#route-index)
- [Channel API (Real-Time Push)](#channel-api-real-time-push)
- [Claude Code CLI Runtime Contract](#claude-code-cli-runtime-contract)

## Response Format

All tools return responses in a standard envelope:

**Success:**
```json
{ "error": false, "data": { ... } }
```

**Error:**
```json
{ "error": true, "code": "ERROR_CODE", "message": "Human-readable description" }
```

### Structured Output (`outputSchema` / `structuredContent`)

Seven data-returning tools additionally advertise an MCP `outputSchema` and emit `structuredContent` so typed clients can validate responses end-to-end:

- `tandem_status`
- `tandem_getTextContent`
- `tandem_getAnnotations`
- `tandem_checkInbox`
- `tandem_listDocuments`
- `tandem_search`
- `tandem_diagnostics`

**No dialect is advertised (#1564).** The SDK converts every `inputSchema` and `outputSchema` with zod 4's `toJSONSchema` at its default draft-07 target, which stamps `"$schema": "http://json-schema.org/draft-07/schema#"` on each one. Claude Code's MCP client validates output schemas as JSON Schema **2020-12 only** and rejects a tool declaring any other dialect *client-side*, so all seven of these vanished from live sessions while the same calls succeeded over raw JSON-RPC. MCP fixes the dialect rather than leaving it to the client — the SDK's own wire types document `inputSchema`/`outputSchema` as "a JSON Schema 2020-12 object" — so the stamp is a spec violation on the SDK's side, and it reaches the wire only because the wire schema passes unknown keys through. `src/server/mcp/schema-dialect.ts` wraps the SDK's `tools/list` handler and removes `$schema` from both halves. That is sound only while nothing emitted is dialect-sensitive, which `tests/server/mcp-schema-dialect.test.ts` checks rather than assumes.

**A consequence worth knowing before editing `output-schemas.ts`:** until #1564 the client rejected these seven outright and so never validated their `structuredContent`. It does now, against schemas carrying `additionalProperties: false` — and the SDK's server-side check does not protect you, because it `safeParse`s in strip mode (an undeclared key passes) and then sends the *original* result rather than the parsed one. A schema that drifts from its handler's payload used to be harmless; it can now fail the tool call in a client that enforces the schema (the Claude Code versions tested, 2.1.250 to 2.1.358, accept such a result; #2782). `tests/server/mcp-output-schemas.test.ts` already catches this by deep-equalling the strip-parsed payload against the emitted one — keep it that way.

**A session open across a Tandem update can hold old schemas.** A client reads output schemas from `tools/list`. After a successful re-initialize, the stdio bridge sends `tools/list_changed`, and Claude Code then lists again; a direct HTTP reconnect lists again too. A client that enforces output schemas and does not list again rejects a response carrying a field the update added (the multi-session ownership flip added `ownership` to `tandem_checkInbox` and `owner` to `tandem_status`) until it reconnects. For such a client the remedy is to restart the session or reconnect Tandem's server (`/mcp` in Claude Code, restarting Claude Desktop). Measured for #2782 on 2026-12-24 (Linux): Claude Code 2.1.310, 2.1.352 and 2.1.358 kept working across a restart into a Tandem with an added field, and 2.1.250 to 2.1.358 did not reject a result that broke its schema. Claude Desktop is untested. [Troubleshooting](troubleshooting.md) carries the symptom.

For these tools, `structuredContent` carries the exact same object as the text envelope's `data` field — the text content is unchanged for backward compatibility. Error responses from these tools are marked with the MCP-level `isError: true` flag (and carry no `structuredContent`); the text content still holds the `{ "error": true, ... }` JSON envelope above. Schemas live in `src/server/mcp/output-schemas.ts`. Per ADR-027, the annotation schemas deliberately omit `type: "note"` — user-private notes can never appear in structured payloads.

### Tool annotations (`readOnlyHint` / `idempotentHint`)

Tools whose repeat is safe advertise MCP `annotations`. Clients act on them, so they are behaviour rather than documentation:

- **Retry.** Since Claude Code 2.1.307 ([changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md): *"only read-only or idempotent tools are now retried"*), a call whose HTTP connection closes mid-call is re-sent only when the tool is read-only or idempotent. Every other Tandem tool is not retried, so a dropped connection can no longer run `tandem_edit` or `tandem_comment` twice.
- **Approval.** Non-interactive Codex refused every Tandem call while none carried a hint ([spike §5c](spikes/2026-09-17-claude-merged-app-and-codex-mcp-probes.md#5c-approval-wall)); its approval gating keys on these hints, so the read-only tools are the ones it may now auto-approve. That has not been re-probed with the hints in place. The eight read-only tools return document text, structure, presence and diagnostics, never annotations, so the Solo hold does not apply to them, and notes and other private records are filtered on the server whatever the client approves.

| Annotations | Tools |
|---|---|
| `readOnlyHint: true` | `tandem_getTextContent`, `tandem_getOutline`, `tandem_listDocuments`, `tandem_search`, `tandem_resolveRange`, `tandem_getContext`, `tandem_getActivity`, `tandem_diagnostics` |
| `idempotentHint: true`, `destructiveHint: false` | `tandem_getAnnotations` (persists range repairs, which converge after one pass, so it is not `readOnlyHint`), `tandem_status` (with `text`, overwrites your status), `tandem_checkInbox` (with a `cursor`, a repeat with the same cursor writes nothing the first call did not, and returns what that cursor is still owed; #2294) |
| `idempotentHint: true`, `destructiveHint: true` | `tandem_exportAnnotations` (the same range repairs, and `writeToDisk` overwrites an existing sidecar) |

The hinted tools also carry `openWorldHint: false`. Everything else is unannotated. **`tandem_checkInbox` is idempotent with a cursor (#2294), and only its writes are:** every write it makes follows from the cursor passed *in* — the acknowledgement it applies (chat stamped read, items marked acknowledged), the numbers it gives items it returns, the numbers it retires — so the same cursor again re-applies an acknowledgement already applied, reuses those numbers and finds nothing left to retire, and its range repairs converge. Its *response* is not fixed: a retry returns what that cursor is owed at the time, which is everything the lost response held (that is the #2294 fix) plus anything that arrived since, less anything that stopped qualifying. **A cursor-less call is not idempotent** — it stamps what it returns into the shared ledger, so a repeat returns none of it — and the hint is still safe there: a client retries only a call whose response it lost, and that first call already stamped those items, so they are gone whether or not it retries; the retry adds no loss and no duplicate, only what arrived since. Its items are annotations and chat, filtered on the server for notes, private records and the Solo hold whatever a client auto-approves. The constants live in `src/server/mcp/tool-annotations.ts`, and `tests/server/mcp-tool-annotations.test.ts` holds one row per tool, with its reason, against the production `tools/list` — a new tool fails it until it gets a row.

### Error Codes

| Code | Trigger |
|------|---------|
| `NO_DOCUMENT` | Tool called before `tandem_open`, or specified `documentId` not found. |
| `NOT_FOUND` | The named **annotation** does not exist (`tandem_resolveAnnotation`, `tandem_removeAnnotation`, `tandem_editAnnotation`, `tandem_annotationReply`), or `tandem_rename` was given a document id that is not open. Distinct from `NO_DOCUMENT`, which is about the document. |
| `FILE_NOT_FOUND` | File doesn't exist, or (`tandem_applyChanges`) the backup directory doesn't. A UNC path is `INVALID_PATH`. |
| `FILE_LOCKED` | File is open in another program (e.g., Word): `EBUSY`, or `EPERM` from any syscall but `open`. Close it first. On Windows, an `EPERM` on the atomic write's `rename` can also be a file with the read-only attribute, which the errno cannot tell apart from a lock. `tandem_open`, `tandem_save` and `tandem_applyChanges` all draw this split the same way. |
| `FORMAT_ERROR` | Unsupported format, file too large (over 16 MB, or too large to keep in sync), invalid regex, or a `tandem_save` write failure no more specific code covers (the errno is in `details.errorCode`). A read-only document is `READ_ONLY`, not this. |
| `FILE_TOO_LARGE` | Inline content exceeds the tool's size cap (e.g. `tandem_appendContent`), or (#2618) `tandem_edit`, `tandem_appendContent` or `tandem_editList` would take the document past the 60 MB Tandem can keep in sync (nothing was written; the message says what to tell the user), or (#1982) `tandem_restoreBackup`'s backup is over the 16 MB file limit or would be too large to keep in sync. `tandem_open` reports the file and sync-state limits as `FORMAT_ERROR`. |
| `INVALID_RANGE` | Offset out of bounds, non-integer, inverted, zero-length, splitting a surrogate pair, text not found, or a range overlapping heading markup. **Usually — not always — carries `details.reason`** (see `tandem_edit`): the two rejections that come from somewhere other than the range validator carry none, namely `tandem_resolveRange`'s "pattern not found" and `tandem_edit`'s heading-markup overlap. Treat `details.reason` as optional. |
| `EMPTY_DOCUMENT` | `tandem_edit` called on an empty document — seed content with `tandem_appendContent` / `tandem_scratchpad({ content })` first. |
| `INVALID_ARGUMENT` | The arguments were well-typed but not usable together. The ones you will actually hit: a newline in `tandem_edit`'s `newText` on a plaintext document (#1460); a `textSnapshot` on a point insertion; `tandem_editList` missing the `markdown` / `checked` its `op` needs; an ADR-027 private note or private comment aimed at `tandem_resolveAnnotation` / `tandem_removeAnnotation` / `tandem_editAnnotation` / `tandem_annotationReply`; an empty `tandem_editAnnotation` patch; `suggestedText` on a non-comment; and `tandem_annotationReply` against a highlight Claude authored, with over-long text, or with `inProgress` alongside `suggestedText` (a user's highlight answers `NOT_OWNED`). |
| `EMPTY_CONVERSION` | `tandem_convertToMarkdown` produced no extractable text from the source `.docx`. |
| `OPEN_FAILED` | `tandem_convertToMarkdown`'s converted file could not be reopened as a new tab. |
| `CONFLICT` | `tandem_convertToMarkdown` could not find a free output filename after exhausting its numbered-suffix attempts; or `tandem_restoreBackup` found the file changed on disk (an autosave) while it was restoring, and wrote nothing (a file deleted meanwhile is still recreated from the backup). |
| `RANGE_MOVED` | Target text has moved. Response includes `resolvedFrom`/`resolvedTo` with relocated coordinates. |
| `RANGE_GONE` | Target text was deleted from the document. |
| `PERMISSION_DENIED` | File path is not accessible (OS-level permission denied): `EACCES`, or on Windows `EPERM` from `open`, which is how a folder you can read but not write, or a file you cannot read, fails there. `tandem_open`, `tandem_save` and `tandem_applyChanges` all answer these with it. |
| `READ_ONLY` | The document is read-only, so the mutation was refused: `tandem_edit`, `tandem_editList`, `tandem_appendContent`, `tandem_applyChanges`, `tandem_restoreBackup` and `tandem_rename`. `tandem_save` instead succeeds session-only with `saved: false` and `reason: "read-only"`, and the annotation tools do not check `readOnly` at all -- annotations are not document content and never reach the file. |
| `EXTERNAL_CONFLICT` | The file changed on disk since Tandem loaded it. Saving is blocked until the user answers the keep-vs-reload banner, so a save reports this rather than claiming success. |
| `FILE_MODIFIED` | **`tandem_applyChanges` only.** The source file's mtime/size moved between the read and the write-back, so it refused to overwrite (`src/server/mcp/docx-apply.ts:345`). On `tandem_save` the same word is a *success* skip `reason`, never an error code -- see that tool's notes. |
| `SOURCE_MISSING` | **`tandem_applyChanges` only.** The source file disappeared before the write-back (`src/server/mcp/docx-apply.ts:336`). Same `tandem_save` caveat as `FILE_MODIFIED`. |
| `RELOAD_IN_PROGRESS` | A reload from disk is mid-flight, or (any build, ownership on or off) a browser tab connected and replaced the document during a reload's read or parse, so nothing was reloaded ([#2610](https://github.com/bloknayrb/tandem/issues/2610)); retry once it settles. `tandem_open` with `force` can answer it this way. |
| `LICENSE_REQUIRED` | Tandem is unlicensed, so its AI features are off (#1521). No individual tool returns it: the `/mcp` transport refuses the session itself, as a JSON-RPC error with code `-32003` whose `data` is `{ error: "LICENSE_REQUIRED", kind, purchaseUrl? }` -- `kind` is `unlicensed` or `unverifiable`, and `purchaseUrl` appears only on `unlicensed`. A session already open is closed by its next request. `tandem_reply` can carry it too, as defence in depth. The editor itself is never refused. Never returned while the gate ships dark. |
| `NO_SUGGESTIONS` | `tandem_applyChanges` found no accepted suggestions to write. |
| `BACKUP_FAILED` | `tandem_applyChanges` could not write its backup, so it refused to touch the original. Also `tandem_open` with `force`, a `tandem_restoreBackup` restore and `tandem_close`: the document had unsaved edits and Tandem could not keep a backup of them, so it changed nothing ([ADR-057](decisions.md#adr-057-undo-not-ask-keep-unsaved-edits-a-claude-action-discards)). |
| `INVALID_NAME` | `tandem_rename` was given a name that is empty, path-separated, or otherwise unusable. |
| `NOT_RENAMABLE` | `tandem_rename` on a document with no on-disk file (a scratchpad or upload). Use Save As instead. |
| `EXTENSION_MISMATCH` | `tandem_rename` was given a name with a different extension. Renaming does not convert formats. |
| `ALREADY_EXISTS` | `tandem_rename`'s destination name is already taken by a file in that directory. |
| `PATH_REJECTED` | `tandem_rename`'s destination path failed its path-safety checks (see that tool's notes). |
| `RENAME_IN_PROGRESS` | `tandem_rename` was called while a save of that document was in progress. Retry. |
| `BAD_REQUEST` | **`tandem_rename` only, on the MCP surface.** The supplied `documentId` has no basename (`src/server/mcp/document.ts:1914`). `/api` routes use this code far more widely -- see [HTTP API](#http-api). |
| `RENAME_FAILED` | `tandem_rename`'s residual arm: the rename failed carrying no more specific code, including a raw errno from the filesystem, which arrives in `details.errorCode`. Every anticipated refusal has its own code, so this one means something unclassified went wrong. |
| `INVALID_PATH` | A supplied path was relative where an absolute one is required (including `tandem_open`'s `filePath`), or used a UNC / extended-length / device-namespace prefix -- or the document has no on-disk location to act on: `tandem_applyChanges` or `tandem_restoreBackup` on an upload or scratchpad. |
| `NOT_OWNED` | `tandem_editAnnotation` was aimed at an annotation Claude did not author, or `tandem_annotationReply` at a record that takes no Claude reply: an imported record or a user's highlight (and, on a build with multi-session ownership off, any user-authored record). Authority over a user's own card belongs to the user; answer a user's comment in its thread with `tandem_annotationReply`, or leave a fresh `tandem_comment` ([#1770](https://github.com/bloknayrb/tandem/issues/1770), [#2360](https://github.com/bloknayrb/tandem/issues/2360)). |
| `DOCUMENT_BUSY` | Multi-session document ownership ([#2358](https://github.com/bloknayrb/tandem/issues/2358), ADR-054; on since the flip, never returned by a build with ownership off). The write tools and `tandem_open` run one at a time per document, and a call that finds the document busy waits at most 20 seconds for its turn. Past that it is refused with this code: **it was not run, nothing was changed, and the caller does not become the owner.** Retryable, but the message says to retry once and then tell the user, because an operation that never finishes (a save stalled on an unreachable drive) keeps the document busy until Tandem restarts; before retrying an edit, read the document again, since the operation ahead may have changed it. `details` is `{ reason, documentId, waitedMs? }` (`waitedMs` is the wait limit that applied, not a measurement) with `reason` `wait-expired`, or `cancelled` for a call whose own request was cancelled before its turn (which no client normally sees). It names no holder: it is about an unfinished operation, not about who owns the document, and it is answered before the ownership check. |
| `NOT_DOC_OWNER` | Multi-session document ownership ([#2358](https://github.com/bloknayrb/tandem/issues/2358), ADR-054; on since the flip, never returned by a build with ownership off). At most one session owns each open document, and a write tool (`tandem_edit`, `tandem_appendContent`, `tandem_editList`, `tandem_save`, `tandem_rename`, `tandem_close`, `tandem_comment`, the four id-keyed annotation tools, `tandem_restoreBackup` in restore mode, `tandem_applyChanges`, `tandem_convertToMarkdown`), `tandem_open` or `tandem_switchDocument` called by another session is refused with this code before anything is written (one exception: a `tandem_open` that lost a race with another session's take while it was reading the disk has already opened or reloaded the document, and its message says so). Reads stay open. Distinct from `NOT_OWNED`, which is about who authored an annotation; `NOT_DOC_OWNER` is answered first. `details` is `{ reason, documentId, holder: { label, displayKind } \| null, cause?, heldDocumentIds? }`, and the message carries its own remedy. `reason`: `held` (another session opened it or was assigned it; only the user can move it), `claimed` (another session picked it up; for a write, `tandem_open` it only if the user asked you to work on it; for `tandem_annotationReply` the message says instead not to answer and not to take the document because of the comment), `default` (Tandem's own Claude is answering it; the same two remedies), `lost` (you held it and lost it; `cause` is `taken` or `taken back`), `answered` (`tandem_annotationReply` on a thread whose latest user reply another session already answered; `holder` is that session), `switch` (`tandem_switchDocument`: ask the user to click the tab), `not-present` (Tandem's own Claude, while off or stopped, holds nothing), `chat` (`tandem_reply` to a chat message another session answers or that is not this session's to answer now; see `tandem_reply`'s ownership paragraph; its `details` carry `documentId` only when the message names a document, and no `cause` or `heldDocumentIds`), `post` (a `tandem_reply` with no `replyTo`, or one naming no message, that is not about a document, while another session answers such chat; since the posts PR). `tandem_reply` also answers `answered` (a reply or acknowledgement to a chat message another session already answered) and, for a post, `held`, `claimed`, `default`, `lost` and `not-present` in forms that fit a post; a post's and a chat reply's `details` carry `documentId` only when there is one, and never `heldDocumentIds`. `heldDocumentIds` is present when the call named no `documentId` and so targeted the active document: it lists the documents the caller holds. A refusal decided by the arguments or by the document's format never makes the caller the owner; the ones each tool already answered first (no such document, read-only, wrong format) are answered before this code. `tandem_open` can also answer `RELOAD_IN_PROGRESS` with ownership on, when the document a path is open as kept changing while the call waited: retry it. |
| `ANNOTATION_RESOLVED` | The annotation is already accepted or dismissed, so `tandem_resolveAnnotation`, `tandem_editAnnotation` and `tandem_annotationReply` refuse it. `tandem_resolveAnnotation` sent this as `ANNOTATION_NOT_PENDING` until #1823; that code is gone. |
| `ACCEPT_REFUSED` | `tandem_resolveAnnotation({ action: "accept" })` on Claude's own annotation, or on one carrying `suggestedText`. Accept is the user's decision; `dismiss` withdraws instead (#1770). |
| `PARSE_BUSY` | A Markdown parse could not start: large Markdown (over 4,096 characters) is read one file at a time in a bounded worker, and its queue was full, the server was shutting down, or start-up's shared reading budget was spent (#2610). Nothing was read or changed. Retry. Returned by `tandem_open`, `tandem_scratchpad`, `tandem_restoreBackup`, `tandem_appendContent` and `tandem_editList`; the last two answer a Markdown argument that the parser refuses as too large, too slow or nested too deeply with `FILE_TOO_LARGE`. |
| `SEARCH_BUSY` | `tandem_search` with `regex: true` was called while its worker queue -- one search running plus three waiting -- was already full. Retry. |
| `INTERNAL_ERROR` | The universal boundary code: a handler threw something no arm translated and `withErrorBoundary` flattened it (`src/server/mcp/response.ts:206`). The message reads `<toolName> failed: ...`. Any tool can return it. It is also the `never`-exhaustiveness arm on `tandem_resolveAnnotation` and `tandem_removeAnnotation`, reachable only if a lifecycle outcome is added without being handled -- which is a compile error first, so that message should never be seen. |

`INTERNAL` -- note the missing `_ERROR` -- is a **different** code and is **not** an MCP one: it belongs to the `/api` surface (`src/server/mcp/routes/_shared.ts`), which has its own code vocabulary. The two annotation exhaustiveness arms carried it by accident until they were corrected; no MCP tool emits it. And `tandem_rename` passes five refusals through from `renameDocument` verbatim -- `NOT_RENAMABLE`, `EXTENSION_MISMATCH`, `ALREADY_EXISTS`, `RENAME_IN_PROGRESS`, `PATH_REJECTED` -- listed under that tool rather than here, because nothing else emits them.

**Snapshot matching ignores which Unicode space separator you transcribed (#1622).** For the two tools that take a caller-supplied `textSnapshot` — `tandem_edit` and `tandem_comment` (with or without `suggestedText`) — a snapshot that matches the document after mapping U+00A0, U+1680, U+2000–U+200A, U+202F, U+205F and U+3000 to an ordinary U+0020 is accepted as a match, and `RANGE_GONE` means the text is absent under that normalization too. This exists because `tandem_getTextContent` returns a no-break space faithfully and it is indistinguishable from an ordinary space when you read it back, so the snapshot you construct can never match by exact bytes. Tab, CR and LF are **not** normalized, and neither are zero-width characters. The server's own internal re-anchoring (the reload remap in `src/server/documents/reload-remap.ts`, which carries annotations across a content-replacing reload) stays byte-exact.

## Coordinate System

All MCP tools use **flat text offsets** -- the same positions you'd get from the document rendered as plain text with heading prefixes (`# `, `## `) and `\n` between paragraphs. Example:

```
# Title\nSome paragraph text\n## Section Two
^0     ^7^8                  ^28^29
```

Offsets 0-1 are `# ` (heading prefix), 2-6 are `Title`, 7 is `\n`, etc. The editor uses ProseMirror positions internally (which differ), but you never need to know that -- MCP tools handle the conversion.

**Offsets are UTF-16 code units, not characters.** They index a JavaScript string, so anything outside the Basic Multilingual Plane -- emoji, many CJK extension characters, musical symbols -- occupies **two** units, not one. That is why an offset falling between the two halves of a surrogate pair is rejected with `INVALID_RANGE` and `details.reason: "surrogate"` (`splitsSurrogatePair` and its use in `src/server/positions.ts:383-390`). Counting characters by eye, or with anything that counts Unicode scalar values, undercounts a document containing them -- another reason to take offsets from `tandem_resolveRange` or `tandem_search` rather than deriving them.

**Important:** Edit ranges that overlap heading markup (e.g., targeting offset 0-1 which is `# `) are rejected with `INVALID_RANGE`. Always target the text content, not the markdown prefix. **The exclusive end is not exclusive here:** a `to` equal to the first character of a heading prefix still resolves into the heading block. On `"para\n## Head\nnext"`, `[0,5)` is rejected with `INVALID_RANGE` even though `to` is exclusive, and `[0,4)` is accepted.

---

## Multi-Document Support

All tools that operate on a document accept an optional `documentId` parameter. If omitted, most target the **active document** (the most recently opened or switched-to document). Two kinds differ: `tandem_checkInbox` polls every open document and tags each item with its `documentId`, and the four tools keyed by annotation ID (`tandem_resolveAnnotation`, `tandem_removeAnnotation`, `tandem_editAnnotation`, `tandem_annotationReply`) default to the open document that holds that annotation, refusing as `ambiguous-document` when more than one does. Use `tandem_listDocuments` to see all open documents and their IDs, and `tandem_switchDocument` to change the default target.

Document IDs are stable -- the same file path always produces the same ID across sessions.

---

## Document Tools

### tandem_open

Open a file in the Tandem editor. Returns a `documentId` for multi-document workflows. It does **not** open a window or a browser tab -- see the notes below.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `filePath` | string | yes | Absolute path to the file to open. A relative path is refused with `INVALID_PATH` rather than resolved against the *server's* working directory. On a Windows server that includes a root-relative path with no drive letter (`\docs\a.md`, `/Users/me/a.md`), which would otherwise pick up the working directory's drive. That is a check on the argument, not containment. There is no root confinement either ([#1666](https://github.com/bloknayrb/tandem/issues/1666), open). |
| `force` | boolean | no | Force reload from disk even if already open, discarding unsaved edits and the session. For an on-disk `.md`/`.txt` file, or a `.pmd` (its body, as Markdown), unsaved edits are first kept as a backup, reported as `backupKept` ([ADR-057](decisions.md#adr-057-undo-not-ask-keep-unsaved-edits-a-claude-action-discards)). Annotations are kept and remapped onto the reloaded text (#2269); a record whose text changed comes back `degraded`. |
| `authoredBy` | `"claude"` | no | Pass when you wrote the file wholesale before opening it, to stamp Claude authorship across its content. Idempotent, and only ever stamps Claude — it cannot forge user attribution. |

**Returns:**
```json
{
  "documentId": "report-a1b2c3",
  "filePath": "C:\\Users\\you\\docs\\report.md",
  "fileName": "report.md",
  "format": "md",
  "readOnly": false,
  "source": "file",
  "tokenEstimate": 1250,
  "pageEstimate": 2,
  "restoredFromSession": false,
  "alreadyOpen": false,
  "forceReloaded": false,
  "message": "Document opened: report.md",
  "wakeUrl": "ws://127.0.0.1:3479/api/wake"
}
```

When a `force` reload discarded unsaved edits, the response also carries `backupKept: { name, timestamp }` and `backupKeptNote`, a sentence telling you to mention it to the user and how to restore it (`tandem_restoreBackup` with `backup: name`). The editor gets an `unsaved-edits-kept` notice at the same time. `POST /api/open` does neither: the backup is kept only for this tool.

`wakeUrl` is omitted when no wake transport is running (stdio mode), and for a caller whose TCP connection does not come from the loopback address (#1952; a tunnel such as `ssh -L` arrives from loopback and still receives it). It is on the tool response only -- `POST /api/open` does not carry it.

**Errors:** `FILE_NOT_FOUND` (doesn't exist), `INVALID_PATH` (relative path, including a drive-less root-relative path on Windows; UNC / extended-length / device-namespace path), `FILE_LOCKED` (open in Word: `EBUSY`, or `EPERM` from a syscall other than `open`), `PERMISSION_DENIED` (`EACCES`, or `EPERM` from `open`), `FORMAT_ERROR` (unsupported format, over 16 MB, or too large to keep in sync; with `force`, a refused reload leaves the document unchanged), `BACKUP_FAILED` (`force` on a document with unsaved edits Tandem could not keep a backup of; nothing was reloaded)

**Example:**
```
tandem_open({ filePath: "C:\\Users\\you\\Documents\\progress-report-feb.md" })
```

**Notes:**
- Supported formats: `.md`, `.markdown`, `.txt`, `.html`, `.htm`, `.pmd`. A Portable Markdown `.pmd` opens its body for editing; its other sections stay in the file, and it is written back only on an explicit save (`EXPLICIT_SAVE_FORMATS`, like `.docx`), merged into the file as it is on disk then. A `.pmd` the save cannot write back byte-exactly (a BOM, CRLF line ends, no `%PMD:end`) still opens editable, with a notice, and its saves are refused. `.docx` is refused while it ships dark, with a message saying Word files aren't supported in this version ([ADR-053](decisions.md#adr-053-docx-ships-dark)); with `.docx` enabled it is editable but written back only on an explicit save (auto-save skips it). `.md`/`.txt` auto-save; **`.html`/`.htm` open read-only (#1798)** — they are in neither save set, so nothing can write them back, and opening them editable meant edits that looked accepted and then vanished on tab close. Annotating an `.html` still works. `.markdown` and `.htm` are aliases — `detectFormat` folds them into `md` and `html`; a `.markdown` keeps its own extension on save.
- **Nothing is launched.** Browser auto-open was removed in #477 (`src/cli/start.ts`), and no code path from this tool shows or focuses the desktop window -- `show_main_window` (`src-tauri/src/lib.rs:869`) is reached only from startup, the tray and app menu, a second-instance launch, and macOS's own file-open event. The document appears as a new tab in an editor that is already open. If none is, open one yourself: the desktop app, or the URL `tandem` prints on startup -- `http://127.0.0.1:3479` in a normal install, or `http://127.0.0.1:5173` when you are running the Vite dev server.
- Opening a file that's already open switches to its tab (returns `alreadyOpen: true`).
- **Auto-reload:** Open documents are automatically reloaded when the file changes on disk (e.g., Claude's Edit tool, `git pull`). Annotations are preserved. A toast notification appears in the editor.
- **Exception — unsaved edits:** if the document has body edits that haven't reached disk, the reload is held and the editor raises a keep-vs-reload banner instead (#1238). Until the user answers it, every save path is blocked, including `tandem_save`, which returns `EXTERNAL_CONFLICT`. Note that `tandem_edit` marks a document dirty, so editing through Tandem and then through your own file-editing tool raises this banner rather than auto-reloading. A document that is read-only because the *user* asked for it (View Changelog, an explicit `readOnly` open) still reloads unconditionally — but a `.html`, read-only only because its format cannot be written back, gets the banner like any other dirty document (#1798). Its Y.Doc is the only copy of those edits, so reloading over them would destroy them.
- Pass `force: true` to manually reload from disk. Discards unsaved edits and the session, keeping the edits first as an `unsaved`-kind backup ([ADR-057](decisions.md#adr-057-undo-not-ask-keep-unsaved-edits-a-claude-action-discards)); annotations are kept and remapped onto the reloaded text, and records whose text changed come back `degraded` (#2269). Returns `forceReloaded: true`. Typically unnecessary now that auto-reload handles external changes.
- Multiple documents can be open simultaneously -- each gets its own tab.
- If a session exists for this file (and the source hasn't changed), annotations are restored.

---

### tandem_scratchpad

Create and open a new Scratchpad tab, optionally seeded with markdown content. A scratchpad has no file: it reopens after a Tandem restart, but its content is lost when the tab is closed. Useful for drafting, brainstorming, or working on throwaway content without touching the filesystem.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `content` | string | no | Optional initial markdown. Block structure (headings, lists, blank-line-separated paragraphs) is parsed into real blocks. |

**Returns:**
```json
{
  "documentId": "scratchpad-a1b2c3",
  "fileName": "Scratchpad.md",
  "format": "md",
  "wakeUrl": "ws://127.0.0.1:3479/api/wake"
}
```

`wakeUrl` is omitted when no wake transport is running (stdio mode), and for a caller whose TCP connection does not come from the loopback address (#1952; a tunnel such as `ssh -L` arrives from loopback and still receives it). Seeding a scratchpad with `content` is a complete task in one call, so this response is what a session that does nothing else arms its wake watch from.

**Example:**
```
tandem_scratchpad({ content: "# Test plan\n\n- Step one\n- Step two" })
```

**Notes:**
- Each call creates a new scratchpad with a unique ID.
- [Scratchpads](glossary.md#scratchpad) use `upload://` synthetic paths. No document file is written; an open one is kept in Tandem's own `sessions/` folder so that it can reopen after a restart.
- Seeded content parses real block structure; to add more later, use `tandem_appendContent`.
- Also available via `Ctrl+N` in the editor or the `+` button in the tab bar.

---

### tandem_getTextContent

Read document as plain text whose offsets match the annotation coordinate system. **A `section` read returns that section's text only, and its offsets are not document offsets.** Read without `section`, or use `tandem_search` / `tandem_resolveRange`, before anchoring.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `section` | string | no | Heading text to read only that section (case-insensitive) |
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns (full document):**
```json
{
  "text": "# Title\nFirst paragraph...\n## Section\nMore text...",
  "filePath": "C:\\Users\\you\\docs\\report.md",
  "documentId": "report-a1b2c3"
}
```

**Returns (section only):**
```json
{
  "text": "## Section\nMore text...",
  "filePath": "C:\\Users\\you\\docs\\report.md",
  "section": "Section"
}
```

**Errors:** `INVALID_RANGE` if section heading not found.

**Example:**
```
tandem_getTextContent({ section: "Cost Summary" })
```

**Notes:**
- Always uses the flat text format (`extractText`) regardless of file format — offsets into a full-document read match the annotation coordinate system exactly. A `section` read carries no base offset, so its offsets are not document offsets. Does not return markdown syntax (no `> `, `- `, etc.).
- Section extraction reads from the matching heading until the next heading at the same or higher level.

---

### tandem_getOutline

Get document structure without full content. Headings only by default (low token cost); pass `includeBlocks` to also list every block with the flat offsets `tandem_edit` and `tandem_editList` take.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `includeBlocks` | boolean | no | Also return every block: node type, flat `[from, to)` range, nesting path and depth, position within its list, and checkbox state. Roughly one entry per block -- omit on large documents unless you need to edit inside a list or a table. |
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns:**
```json
{
  "outline": [
    { "level": 1, "text": "Monthly Progress Report", "index": 0 },
    { "level": 2, "text": "Executive Summary", "index": 1 },
    { "level": 2, "text": "Cost Summary", "index": 5 },
    { "level": 3, "text": "Labor Costs", "index": 6 }
  ],
  "totalNodes": 24
}
```

**With `includeBlocks: true`**, a `blocks` array is added. For `- [ ] todo one` / `- [x] done two`:
```json
{
  "blocks": [
    { "from": 0, "to": 8,  "node": "paragraph", "path": [0, 0, 0], "depth": 2,
      "container": "listItem", "listType": "bullet", "listItemIndex": 1, "checked": false },
    { "from": 9, "to": 17, "node": "paragraph", "path": [0, 1, 0], "depth": 2,
      "container": "listItem", "listType": "bullet", "listItemIndex": 2, "checked": true }
  ]
}
```

**Why this exists:** the flat text those offsets index is structurally blind -- the list above reads as `"todo one\ndone two"`, with no markers, no nesting and no checkbox state. Without `blocks` there is no way to tell a list item from a paragraph, so the list-editing tools are undiscoverable.

Two details worth knowing, because they are asymmetries in the coordinate system rather than in this tool:
- A **top-level** heading's `from` points *past* its `"## "` prefix; a **nested** heading (`- # Section`) starts at its text, because the flat projection emits a prefix only at top level.
- `checked` is **absent** for a plain bullet rather than `false` -- a plain bullet stores no attribute, and reporting `false` would claim an unticked checkbox that is not in the document.

**Best practice:** Call this first on large documents to understand structure, then use `getTextContent(section)` for targeted reads. Call it with `includeBlocks: true` before any `tandem_editList` call, and re-read after an edit rather than reusing stale offsets.

---

### tandem_edit

Replace the text in `[from, to)` with `newText`, inserted literally and never parsed as Markdown. `from === to` is a point insertion. A range inside one block edits that block; a range whose ends are in different top-level blocks merges them (and is refused with `INVALID_RANGE` if either end is inside a list, blockquote or table). Use `tandem_appendContent` or `tandem_editList` for new block structure.

**Formatting of the new text follows the editor (#1823).** A replacement takes the marks of the first character it replaces, so rewording a bold word or a link's text keeps it bold, or linked. A point insertion takes the marks of the character before it (at the start of a block, of the character after it; right after a line break, none), so an insertion inside or at the end of bold text, or a link, continues it. The exception is raw markdown source the editor shows verbatim, such as a footnote reference `[^1]`. New text placed at the edge of such a run stays plain and is escaped on save, so `*x*` typed after `[^1]` is saved as `\*x\*`, not as emphasis. Text inside the run stays part of it, and so does text placed between two adjacent runs (`[^1][^2]`), which read as one run. This is the same rule Accept and typing in the editor follow.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `from` | number | yes | Start position (flat text offset, in UTF-16 code units) |
| `to` | number | yes | End position (flat text offset, in UTF-16 code units) |
| `newText` | string | yes | Replacement text. Single-block only: a newline is inserted literally in markdown/`.docx` and **refused** in a plaintext document (see Notes) |
| `documentId` | string | no | Target document ID (defaults to active document) |
| `textSnapshot` | string | no | The text you expect to find at `[from, to]`. Strongly recommended: on mismatch the edit is refused rather than applied to whatever moved into that range. **Do not pass back a `textSnapshot` read from an annotation whose `textSnapshotTruncated` is `true`** — it is only the first 200 characters, so it relocates to a 200-character range and the edit lands on a shorter span than the annotation covers (#1486). Read the current text instead. |

**Returns:**
```json
{ "edited": true, "from": 42, "to": 67, "newTextLength": 31 }
```

**An edit that deletes the whole text of your own pending annotation dismisses it.** The record turns `dismissed` with `dismissReason: "text-deleted"`, and the result lists its id in `dismissedAnnotations` (absent when nothing was dismissed). Only your own annotations are touched, never the user's or a local model's, and only when the edit removes all of their text: a partial edit leaves them pending. A `newText` that still contains the identical text as a whole word keeps them, anchored to that copy (the one nearest where the text was); a copy inside a longer word ("art" in "Start") does not count. The same happens when the user deletes an annotation's text in the editor (any annotation, any author). For your own annotations you are told through `annotation:dismissed`, whose `reason` is `"text-deleted"`; the user's own annotations send no event, as with any dismissal of theirs. The user's Ctrl+Z returns the annotation to pending, with no event.

**Errors:** `INVALID_RANGE`, `READ_ONLY` (read-only document), `INVALID_ARGUMENT` (`newText` contains a line break in a plaintext document — see below, or a `textSnapshot` on a point insertion), and — only when `textSnapshot` is supplied — `RANGE_MOVED` (the text shifted; the error carries the relocated `resolvedFrom` / `resolvedTo`) or `RANGE_GONE` (the text was deleted)

An `INVALID_RANGE` carries `details.reason`, a closed enum you can branch on rather than parse:

| `details.reason` | Meaning |
|---|---|
| `non-integer` | `from` or `to` is not an integer. (The schema also rejects this, so you normally see a protocol error first.) |
| `inverted` | `from > to`. |
| `out-of-bounds` | `from < 0`, or `to` past the end of the document. `to === length` is valid. |
| `empty` | For `tandem_edit`, `from === to` **and** an empty `newText` — the one genuine no-op. **Point insertion is supported:** `tandem_edit({ from: n, to: n, newText: "X" })` inserts at `n`, and it is the only mid-document insert path. Two things to know about it: **omit `textSnapshot`** (a zero-length range matches no text, so a snapshot always looks stale — the call is refused with `INVALID_ARGUMENT` rather than letting the `RANGE_MOVED` retry turn your insert into a replacement), and `from: 0` on a document that opens with a heading is refused as `INVALID_RANGE` (heading markup, which carries no `details.reason`), since offset 0 sits inside the `# ` prefix — insert after the prefix, or at the start of the first body block. For `tandem_comment`, `from === to` alone, since an annotation needs a span to anchor to. |
| `surrogate` | An offset falls between the two halves of a surrogate pair (inside an emoji or other astral character). Move it to either side of the character. |
| `unresolvable` | The offsets could not be resolved against the document structure. Only `tandem_edit` can reach it, only at `(0, 0)`, and only on a document whose top-level children are not block elements — a shape no writer in Tandem produces. An actually-empty document answers `EMPTY_DOCUMENT` instead. |
| `frontmatter` | The document starts with YAML or TOML front matter, and the write (`tandem_edit`, or a `tandem_comment` with `suggestedText`) would leave it broken. Change only the lines between its two fences. To add text to the body, insert at the first body block (the message gives the offset) or use `tandem_appendContent`. To remove the front matter, replace its whole range with an empty string. |

**With a mismatched `textSnapshot`, a staleness outcome wins over `out-of-bounds`.** The staleness check runs first by design — after an external edit shortens the file, stale offsets past the new end must relocate rather than be refused — so the `reason` set above is exhaustive only for a call that supplies no `textSnapshot`.

**Example:**
```
// First, find the text you want to edit:
tandem_resolveRange({ pattern: "$12.4 million" })
// Returns: { from: 180, to: 193, text: "$12.4 million", occurrence: 1, totalCount: 1, ambiguous: false }

// Then edit it:
tandem_edit({ from: 180, to: 193, newText: "$13.1 million" })
```

**Notes:**
- Always use `tandem_resolveRange` first to get safe offsets.
- Newlines in `newText` are inserted as literal characters, not new paragraphs — **in a markdown or `.docx` document. In a plaintext one (`.txt`; `.html` is read-only and refused earlier) a newline is REFUSED with `INVALID_ARGUMENT` (#1460).** Those formats spell a paragraph boundary and an intra-paragraph break identically, so a literal newline would save to bytes that reopen as two paragraphs — the document coming back a different shape than the one written. Issue one `tandem_edit` per line instead. (`tandem_appendContent` is not a substitute — it refuses any non-markdown document outright.) The refusal is deliberate rather than a silent split: `newText` is inserted literally and never creates a block, and `RANGE_MOVED`'s retry contract assumes the inserted text stays inside one block.
- Cross-element edits (spanning multiple paragraphs) are supported but merge into one paragraph.
- Edits appear instantly in the editor.
- Read-only documents (uploads, and files opened with `readOnly`) reject edits -- use annotations instead. A disk-opened `.docx` is **not** read-only (#576).
- On an **empty** document `tandem_edit` returns `EMPTY_DOCUMENT` -- seed content with `tandem_appendContent` or `tandem_scratchpad({ content })` first.

---

### tandem_appendContent

Append **structured** markdown to the end of the document. Unlike `tandem_edit` (which inserts text literally into existing blocks), this parses headings, lists, and blank-line-separated paragraphs into real blocks. Non-destructive -- existing content and annotations are untouched. Also seeds an empty document.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `content` | string | yes | Markdown to append. Block structure (headings, lists, blank-line-separated paragraphs) is parsed into real blocks. |
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns:**
```json
{ "appended": true, "blockCount": 3 }
```

**Errors:** `READ_ONLY` (read-only document), `FORMAT_ERROR` (non-markdown document), `FILE_TOO_LARGE` (content over the 1 MB inline cap, or no room for it in the document), `NO_DOCUMENT`

**Example:**
```
// Seed an empty scratchpad, then add a section:
tandem_scratchpad()
tandem_appendContent({ content: "# Notes\n\n- First point\n- Second point\n\nA closing paragraph." })
```

**Notes:**
- Content is **appended at the end** — it never deletes or overwrites existing content. To replace text, use `tandem_edit`; to reload a file wholesale, use `tandem_open({ force: true })`.
- Appending shifts no existing offsets, so existing annotations and authorship ranges stay valid.
- Appended text is attributed to Claude (authorship overlay), matching `tandem_edit`.
- Markdown documents only. Non-markdown documents are rejected with `FORMAT_ERROR` -- the check is the document's format, not its read-only flag.
- To add an item **inside** an existing list rather than at the end of the document, use `tandem_editList`.
- For arbitrary mid-document insertion of a **non-list** block, there is still no direct path: use `tandem_edit` per block, or open the file after writing it. `tandem_editList` closes this gap for list items only -- its `insertAfter`/`insertBefore`/`remove` machinery is general, but the tool deliberately refuses a target outside a list.

---

### tandem_editList

Change the **shape** of a list: add an item, remove one, or tick a checkbox. Does not change the wording of an item -- `tandem_edit` does that, and since it resolves to the textblock owning an offset it reaches inside list items, blockquotes and table cells.

Target an item by a flat offset anywhere inside it. Flat text is structurally blind (`- [ ] task item` reads as bare `task item`), so call `tandem_getOutline({ includeBlocks: true })` first to see which lines are items, their nesting, and their checkbox state.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `at` | number | yes | Flat offset anywhere inside the target list item. |
| `op` | string | yes | `insertAfter` \| `insertBefore` \| `remove` \| `setChecked`. |
| `markdown` | string | insert only | The NEW item(s), one per line (`- text`); indent two spaces to nest. A non-list block is wrapped as an item. Never re-send the target item's own text. |
| `checked` | boolean \| null | `setChecked` only | `true` ticks, `false` unticks, `null` removes the checkbox and leaves a plain bullet. |
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns:**
```json
{ "edited": true, "op": "insertAfter", "insertedCount": 1, "atItemIndex": 2 }
```

**Errors:** `READ_ONLY` (read-only document), `FORMAT_ERROR` (a plaintext format, which has no list structure; or `setChecked` on a `.docx`, since Word lists have no checkbox state), `INVALID_RANGE` (offset is not inside a list -- the message names `tandem_edit` and `tandem_appendContent` as the alternatives), `INVALID_ARGUMENT` (missing `markdown` or `checked`), `FILE_TOO_LARGE`, `EMPTY_DOCUMENT`, `NO_DOCUMENT`

**Format support:** markdown **and `.docx`** -- Word documents hold real bulleted and numbered lists and Tandem writes them back on save, so the ops apply there too; only `setChecked` is markdown-only (`.md` and `.pmd`, which has boxes since spec aad68c6). Plaintext formats (`.txt`, `.html`) have no list model at all.

**No `move` or list-type conversion, deliberately -- and reordering by hand is lossy.** Yjs has no move primitive and `nodeName` is immutable, so relocating an item or switching a list between bulleted and numbered means delete-and-rebuild, which destroys the annotations, authorship and CRDT anchors on everything it touches -- the same loss the range-replace design was rejected for. Composing `remove` + `insertAfter` to reorder has exactly that cost: **the moved item's annotations and authorship do not survive**, and nothing warns you. Prefer leaving the item where it is, or accept the loss knowingly.

**Why path-addressed rather than range-replacing:** a `replaceBlock(from, to, markdown)` shape was drafted and withdrawn. It would make the caller re-emit every block it touched, but `extractText` strips inline marks and there is no per-block markdown reader -- so every call that meant to *preserve* a sibling would have silently deleted that sibling's bold, links and code spans. Each op here touches only what changes: `setChecked` is a single attribute write, and an insert never rebuilds a neighbour.

**Example:**
```
// See the list, then add an item after the second one:
tandem_getOutline({ includeBlocks: true })
tandem_editList({ at: 42, op: "insertAfter", markdown: "- A new point" })

// Tick a task off:
tandem_editList({ at: 42, op: "setChecked", checked: true })
```

---

### tandem_save

Save the current document back to disk. Uses atomic write (temp file + rename).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `documentId` | string | no | Target document ID (defaults to active document) |
| `allowImageLoss` | boolean | no | **Registered only when `.docx` is enabled (ADR-053).** **Destructive.** Save a `.docx` whose body pictures the import dropped, permanently removing them from the file on disk. Defaults to `false` — the save is refused (#1755, #1941). Ask the user first; `tandem_convertToMarkdown` keeps both the pictures and the edits |

**Returns:**
```json
{ "saved": true, "filePath": "C:\\Users\\you\\docs\\report.md" }
```

A save that did not reach disk answers `saved: false` with `sessionOnly: true` and a machine-readable `reason` (#1798 — it used to answer `saved: true`, which is why `.html` edits looked accepted and were then lost on tab close):

```json
{ "saved": false, "sessionOnly": true, "reason": "UNSUPPORTED_FORMAT",
  "filePath": "C:\\Users\\you\\docs\\report.html",
  "message": "Session saved (annotations preserved). Source file unchanged — this format (html) cannot be written back to disk." }
```

`reason` is `"upload"` (no disk path), `"read-only"` (the user asked for read-only, and the format *is* writable), or one of the disk-save skip codes:

| `reason` | Meaning |
|---|---|
| `NOT_OPEN` | No such open document |
| `PROMOTION_REQUIRED` | Scratchpad/upload — needs Save As first |
| `UNSUPPORTED_FORMAT` | The format has no path back to disk (`.html`) |
| `ADAPTER_UNAVAILABLE` | The adapter cannot write this format |
| `SAVE_IN_PROGRESS` | Another save is holding the per-document lock, or (a `.pmd`) the document changed inside Tandem while it saved; save again |
| `FILE_MODIFIED` | The file's mtime moved under the save guard |
| `SOURCE_MISSING` | The source file is gone |
| `FILE_STATE_UNAVAILABLE` | The file's state could not be read |
| `NO_CHANGES` | The file is read-only on disk and the document has no unsaved changes, so there was nothing to write and nothing to ask the user (#2273) |
| `READ_ONLY_FILE` | The file is read-only on disk (POSIX permissions, or the Windows Read-only attribute), so Tandem asked the user in the editor before overwriting it (#2273). There is no override parameter: the answer is the user's. The message says not to close the document meanwhile |

Three further skip codes exist on `SaveResult` but **cannot reach `tandem_save`'s `reason`**: `READ_ONLY` and `EXTERNAL_CONFLICT` are handled earlier (the first short-circuits to the read-only branch above, the second returns an `EXTERNAL_CONFLICT` *error*), and `EXPLICIT_ONLY` fires only for the auto-save trigger, which `tandem_save` never is.

**Notes:**
- Read-only documents save their session only (annotations persist), not the source file, and answer `saved: false`.
- A Portable Markdown (`.pmd`) document is written only by an explicit save. The save merges the edited body into the file as it is on disk and keeps every other section; the result's `notices` (present only when there are any) list what it changed besides the text, such as a signature that no longer matches or a comment whose passage was deleted. Comments made in Tandem go into the file's comments section only when the user has said yes for that file, in the editor, which asks once; no tool can answer for the user, and only the user's own save (never `tandem_save`) changes that section. That save writes the user's and Claude's comments and their replies, updates or removes the ones Tandem wrote before, and never touches a comment someone else wrote. Notes and highlights never go in, except a reply the user typed under one of the file's own comments; what Solo mode holds waits. A comment that can't be written is counted in `notices`, and the rest of the save goes ahead. A file the save cannot write back exactly is refused as `FORMAT_ERROR` with `details.errorCode: "PMD_DISK_INVALID"`, and one whose merge Tandem could not verify as `"PMD_SAVE_REFUSED"`; neither writes anything, and the message names the way out (the editor's Save As writes a Markdown copy). When bold, italic or strikethrough is what could not be written, the message says which and what to change, and `details.spot: { from, to }` gives the first such place as flat offsets (left out if the document changed meanwhile or the place can't be mapped; a whole block when no one mark is at fault). A save the parse queue is too busy to run answers `PARSE_BUSY`: retry it. One cut short because the document changed inside Tandem meanwhile (a restore or reload) is skipped as `SAVE_IN_PROGRESS`, and one whose file is gone as `SOURCE_MISSING`.
- Writable `.docx` documents save on **explicit save only** (never auto-save). The save writes the document body **plus pending `comment`-type annotations as Word comments** (`comments.xml` + range markers), anchored to their current ranges (#1068). `note` and `highlight` annotations are never written to the file (ADR-027), so un-promoted imported Word comments — which live as private notes until batch-promoted — are dropped from the saved file. Accepted/dismissed comments are dropped too (Word has no resolved-state channel we can write). Threaded replies flatten into the comment body with attribution lines; private replies (including imported Word reply threads) are never written.

**Errors:** `FILE_LOCKED` (file open in another program: `EBUSY`, or `EPERM` from the atomic write's `rename`; a file with the Windows Read-only attribute is caught before the write and answers `reason: "READ_ONLY_FILE"` instead), `PERMISSION_DENIED` (`EACCES`, or `EPERM` from `open`: on Windows, a folder you can read but not write), `FORMAT_ERROR` (any other write failure; the errno is in `details.errorCode`). A save refused before touching the file -- the regenerated `.docx` failed post-write verification, or the import dropped body pictures the export would strip (#1755) -- is also `FORMAT_ERROR`, with `details.errorCode: "VERIFY_BLOCKED"`; it is not a top-level code ([#2004](https://github.com/bloknayrb/tandem/issues/2004)). Of the two, only the **dropped-pictures** refusal is overridable: re-calling with `allowImageLoss: true` saves the document without those pictures (#1941). A failed post-write verification is not overridable at all — that verdict says the regenerated file is broken, a different claim — and the browser has its own exit, the **Save anyway without pictures** button in the document's fidelity notice.

---

### tandem_status

Check editor status (running state, open documents, active document) and optionally update the AI's status text (Claude's, in the default integration; any connected MCP client can set it). With multi-session ownership on, the status bar shows a document's status only from the session that holds it, named as its tab badge names it, and a session that does not hold the document writes nothing and gets a `warning` saying so ([#2167](https://github.com/bloknayrb/tandem/issues/2167)). On a document nobody holds, the status shows, named after whoever set it.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `text` | string | no | Status text for the editor status bar (e.g., `"Reviewing cost figures..."`). When omitted, read-only mode. |
| `focusParagraph` | number | no | Index of paragraph Claude is focusing on (renders blue tint + animated gutter bar). Only used when `text` is provided. |
| `focusOffset` | number | no | Flat text offset alternative to `focusParagraph` for paragraph targeting. Only used when `text` is provided. |
| `documentId` | string | no | Target document ID for status display (defaults to active document). Only used when `text` is provided. |

**Returns (read mode — no `text` param):**
```json
{
  "running": true,
  "activeDocument": { "documentId": "report-a1b2c3", "filePath": "...", "format": "md" },
  "openDocuments": [
    { "documentId": "report-a1b2c3", "filePath": "...", "format": "md", "readOnly": false },
    { "documentId": "invoice-d4e5f6", "filePath": "...", "format": "docx", "readOnly": true }
  ],
  "documentCount": 2,
  "mode": "tandem",
  "modeProvenance": { "source": "client", "connection": "a1b2c3d4", "at": 1710936000000, "value": "tandem" },
  "storeReadOnly": false,
  "wakeUrl": "ws://127.0.0.1:3479/api/wake"
}
```

`modeProvenance` says who last wrote the CTRL_ROOM mode key -- `client` with an opaque per-connection tag, `server` with the origin tag of the helper that wrote it, `restore` (the value arrived with the ctrl-session replay), or `unknown` -- when, and what the key read at that moment. It is `null` before any write has been observed. It names the last *transaction that touched the key*, which under a lost concurrent tie is not necessarily the writer of the value `mode` reports: compare `modeProvenance.value` against `mode`. MCP only (loopback, or token-gated on LAN); `GET /api/mode` does not carry it.

`storeReadOnly` reports whether the durable annotation store could take its lock; when `true`, annotations live only for this run. `wakeUrl` is the `/api/wake` WebSocket endpoint ([ADR-049](decisions.md)) -- where the client can hold a watch, arming one there is the push path that needs no install and no flag. Claude Code gives each watch a deadline of at most 30 minutes, and the bundled skill re-arms it on the expiry notice (#2128). It is omitted when no endpoint is available (stdio mode), and for a caller whose TCP connection does not come from the loopback address, since the address names `127.0.0.1` (#1952). `tandem_status` is not its only producer: `tandem_open` and `tandem_scratchpad` return the same field, so a session whose whole task is one call can still arm. `tandem_checkInbox` deliberately does NOT carry it -- it is polled every few tool calls, and re-offering the address that often invites a second watch. See [architecture.md](architecture.md) for how it relates to the other push paths.

**Returns (write mode — with `text` param):**
```json
{ "status": "Reviewing cost figures..." }
```

**Example (show progress while reviewing):**
```
tandem_status({ text: "Reviewing cost figures...", focusParagraph: 8 })
```

**Example (clear status when done):**
```
tandem_status({ text: "Done" })
```

**Notes:**
- `mode` (read mode) reflects the user's current collaboration mode: `"tandem"` (active collaboration — annotate freely) or `"solo"` (focused work — hold annotations until mode switches back to `"tandem"`).
- Status text appears in the bottom bar of the editor as "Claude — [text]".
- `focusParagraph` index highlights that paragraph with a soft blue tint and animated gutter bar.
- Returns a `warning` field (write mode) if no document is open.

---

### tandem_close

Close a document's tab (the active document if no `documentId` is specified); if it was the active document, another open document, if any, becomes active. **Closing does not save:** edits not yet written by `tandem_save` or autosave are discarded (unless an external-change conflict is pending, whose session is kept), and a scratchpad's content is gone. Annotations on an on-disk file are kept and return when it is reopened. For an on-disk `.md`/`.txt`/`.pmd` file the discarded edits are first kept as a backup, reported as `backupKept` with a `backupKeptNote`, and restorable with `tandem_restoreBackup` once the file is reopened ([ADR-057](decisions.md#adr-057-undo-not-ask-keep-unsaved-edits-a-claude-action-discards)). If that backup cannot be kept, the document stays open and the call answers `BACKUP_FAILED`. `POST /api/close`, which the editor confirms itself, keeps a backup only for a dirty `.pmd`, as the user's own (no kept-edits banner), and none when sent `discardUnsavedEdits: true` (the editor's "close anyway" after a `409 BACKUP_FAILED`).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `documentId` | string | no | Document ID to close (defaults to active document) |

**Returns:**
```json
{ "closed": true, "was": "C:\\Users\\you\\docs\\report.md", "activeDocumentId": "invoice-d4e5f6" }
```

---

### tandem_rename

Rename an open on-disk document's file, keeping the same directory and extension (no format conversion, no move). The documentId / collaboration room stays stable — only the path and tab label change, and annotations follow the file. Renames the active document if no `documentId` is given.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `newName` | string | yes | New basename only (e.g. `"notes.md"`). Must keep the same extension. |
| `documentId` | string | no | Document ID to rename (defaults to active document) |

**Returns:**
```json
{ "renamed": true, "from": "C:\\Users\\you\\docs\\draft.md", "to": "C:\\Users\\you\\docs\\final.md", "fileName": "final.md" }
```

**Notes:** Only on-disk files (`source: "file"`) are renamable — scratchpads/uploads use Save As, and read-only docs (uploads, `readOnly` opens) are rejected. A disk-opened `.docx` is renamable (#576). The basename is validated against path separators, `..`, Windows-illegal characters (`< > : " | ? *`, the `:` NTFS alternate-data-stream vector), reserved device names (`CON`/`NUL`/`COM1`…), trailing dots/spaces, and UNC/symlink targets.

**Errors:** `NOT_FOUND`, `READ_ONLY`, `NOT_RENAMABLE`, `INVALID_NAME`, `EXTENSION_MISMATCH`, `ALREADY_EXISTS`, `RENAME_IN_PROGRESS`, `INVALID_PATH`, `PATH_REJECTED`, `RENAME_FAILED` (an unclassified failure; the raw errno, when there is one, is in `details.errorCode`)

---

### tandem_listDocuments

List all open documents with their IDs, file paths, and formats.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| *(none)* | | | |

**Returns:**
```json
{
  "documents": [
    { "id": "report-a1b2c3", "filePath": "...", "fileName": "report.md", "format": "md", "readOnly": false, "source": "file", "isActive": true },
    { "id": "invoice-d4e5f6", "filePath": "...", "fileName": "invoice.docx", "format": "docx", "readOnly": true, "source": "upload", "isActive": false }
  ],
  "activeDocumentId": "report-a1b2c3",
  "count": 2
}
```

**Owner labels** (multi-session document ownership, [#2358](https://github.com/bloknayrb/tandem/issues/2358), ADR-054's 5c amendment; on since the flip): each listed document also carries `owner` (ownership design §5.7). `owner` is `{ label, displayKind, kind, you }`, or `null` when no session holds the document (a session the user released it from must `tandem_open` it before it can write there again): `label` is the holding session's server-minted label (e.g. `owner-k7qx`), `displayKind` one of `"Tandem's Claude"`, `"terminal"`, `"Claude Desktop"` or `"other app"`, `kind` how it holds the document (`default`, `claimed`, `opened` or `assigned`), and `you` whether that session is the caller. It names no owner id, owner handle or session id. A read never claims a document, so calling the tool changes no owner. `tandem_switchDocument`'s result carries the same `owner` for the document it switched to.

---

### tandem_switchDocument

Switch the active document. Tools will operate on this document by default.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `documentId` | string | yes | Document ID to switch to |

**Returns:**
```json
{ "activeDocumentId": "invoice-d4e5f6", "filePath": "...", "fileName": "invoice.docx" }
```

**Errors:** `NO_DOCUMENT` if document ID not found among open documents.

**The owner label** (multi-session document ownership, [#2358](https://github.com/bloknayrb/tandem/issues/2358), ADR-054's 5c amendment; on since the flip): the result also carries `owner` for the document switched to, the same `{ label, displayKind, kind, you }` or `null` as a `tandem_listDocuments` entry. A switch never claims, and a switch to a document another session holds is refused, so a switch that succeeds reads either the caller's own label (`you: true`) or `null`. The tool declares no output schema, so `tools/list` is unchanged either way.

---

### tandem_convertToMarkdown

> **Ships dark ([ADR-053](decisions.md#adr-053-docx-ships-dark)).** Not registered in a release build, because `.docx` support is out of the live build for now. This entry documents the tool as it behaves with `.docx` enabled.

Convert a `.docx` document to an editable Markdown file. Writes the `.md` file to disk and opens it as a new tab.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `documentId` | string | no | Document ID of the `.docx` to convert (defaults to active document) |
| `outputPath` | string | no | Custom output **directory** for the `.md` file, which must already exist (defaults to the `.docx`'s own directory). The filename is always derived from the source document — a caller cannot name the file that gets created ([#1654](https://github.com/bloknayrb/tandem/issues/1654)). |

**Returns:**
```json
{
  "converted": true,
  "outputPath": "C:\\Users\\you\\docs\\report.md",
  "documentId": "report-a1b2c3",
  "fileName": "report.md",
  "message": "Converted to Markdown: report.md"
}
```

**Notes:** The source document must be a `.docx` file. The converted Markdown file opens as a new editable tab alongside the original `.docx`.

**Errors:** `NO_DOCUMENT` (no active document, or `documentId` names a document that is not open; message names the id), `FILE_NOT_FOUND` (the `outputPath` directory does not exist; message names the resolved directory), `INVALID_PATH` (relative path, UNC path, an upload with no disk location, `outputPath` naming an existing file, or the resolved output directory failing `realpath` with `ENOTDIR`/`ELOOP`/`ENAMETOOLONG`), `PERMISSION_DENIED` (`EACCES`/`EPERM` on the output directory, from whichever syscall trips first — `realpath`, `findAvailablePath`'s existence probe, or the write itself. A directory the caller can read but not write gets all the way to the *write*, which is the ordinary Windows shape), `FORMAT_ERROR` (source is not `.docx`), `EMPTY_CONVERSION` (conversion produced no extractable text), `CONFLICT` (`findAvailablePath` could not find a free filename after 1000 attempts), `OPEN_FAILED` (converted file could not be reopened as a new tab), `INTERNAL_ERROR` (write-path filesystem failures that are not permission errnos, e.g. `ENOSPC`/`EROFS`)

---

## Annotation Tools

Annotations are metadata stored in `Y.Map('annotations')` on the shared document -- they don't modify the document text itself. Each annotation has an `id`, `author` (claude/user/import), `type`, `range`, `content`, `status` (pending/accepted/dismissed), and `timestamp`. A dismissed one may carry `dismissReason: "text-deleted"`: nobody pressed Dismiss, an edit deleted its whole text. The `import` author is used for Word comments extracted from `.docx` files on open.

### tandem_comment

Add a comment attached to a text range. Appears in the side panel. Use `suggestedText` for replacement proposals. There is no tool for creating highlights; they are the user's. (An AI-authored comment's `author` field carries the literal string `"claude"` today as a pre-ADR-038 data-model artifact; the provider-keyed refactor is #2115.)

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `from` | number | yes | Start position |
| `to` | number | yes | End position |
| `text` | string | yes | Comment text |
| `suggestedText` | string | no | Proposed replacement text. When set, the comment renders as a tracked-change suggestion with accept/reject controls. |
| `documentId` | string | no | Target document ID (defaults to active document) |
| `textSnapshot` | string | no | Expected text at range — returns `RANGE_MOVED` with relocated range on mismatch, or `RANGE_GONE` if deleted. Same caveat as `tandem_edit`: never pass back a snapshot flagged `textSnapshotTruncated`. |

**Returns:**
```json
{ "annotationId": "ann_1710936000000_d4e5f6" }
```

**Example (plain comment):**
```
tandem_comment({ from: 42, to: 67, text: "This section needs more detail" })
```

**Example (replacement suggestion):**
```
tandem_comment({
  from: 180, to: 193,
  text: "Q3 revenue was updated in the latest financial report",
  suggestedText: "$13.1 million"
})
```

---

### tandem_getAnnotations

Read annotations, optionally filtered by author/type/status. For checking new user actions, prefer `tandem_checkInbox`.

User notes are **always excluded** — they are private to the user (ADR-027) and cannot be requested via any filter. Imported `.docx` reviewer comments land as private notes (`author: "import"`, `type: "note"`) and stay excluded until the user batch-promotes them via the side rail, at which point they surface as `author: "user"`, `type: "comment"`. The `notesExcluded` response field reports how many notes were filtered out (including not-yet-promoted imports). Each returned annotation includes a `replies` array (comment parents only; user-private replies are stripped, and so is any reply whose `private` flag is not literally `false` or absent, or whose author is not `user` or `claude` — #2460).

Since [#1619](https://github.com/bloknayrb/tandem/issues/1619)/[#1710](https://github.com/bloknayrb/tandem/issues/1710), records whose stored `audience` is not `outbound` are **excluded on every Claude-facing read**, matching the channel. That covers user highlights (ADR-027 has always said they are not sent to Claude) and any legacy or stale-tab `{type: "comment", audience: "private"}` record. The `privateExcluded` response field reports the count; it is omitted when zero.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `author` | enum | no | `user`, `claude`, or `import` |
| `type` | enum | no | `highlight`, `comment` — `highlight` never returns a user highlight: every user highlight is stamped `audience: "private"` (ADR-027). Claude has no highlight-creating tool and nothing seeds one in its name (the tutorial highlight on `sample/welcome.md` is the user's since [#1725](https://github.com/bloknayrb/tandem/issues/1725)), so in practice this returns nothing; only a Claude-authored highlight from an older store could appear |
| `status` | enum | no | `pending`, `accepted`, `dismissed` |
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns:**
```json
{
  "annotations": [
    {
      "id": "ann_1710936000000_a1b2c3",
      "author": "claude",
      "type": "comment",
      "range": { "from": 42, "to": 67 },
      "content": "This figure doesn't match the invoice",
      "status": "pending",
      "timestamp": 1710936000000,
      "audience": "outbound",
      "textSnapshot": "the $42,500 figure",
      "replies": []
    }
  ],
  "count": 1,
  "notesExcluded": 2
}
```

`notesExcluded` reports how many `note`-type annotations were filtered out (only present when > 0). Notes cannot be read via MCP — they are user-private (ADR-027).

**The owner label** (multi-session document ownership, [#2358](https://github.com/bloknayrb/tandem/issues/2358), ADR-054's 5c amendment; on since the flip): the response also carries a top-level `owner` for the document it read (the named one, or the active one when `documentId` is omitted), as `tandem_listDocuments` does (ownership design §5.7). `owner` is `{ label, displayKind, kind, you }`, or `null` when no session holds the document (a session the user released it from must `tandem_open` it before it can write there again): `label` is the holding session's server-minted label (e.g. `owner-k7qx`), `displayKind` one of `"Tandem's Claude"`, `"terminal"`, `"Claude Desktop"` or `"other app"`, `kind` how it holds the document (`default`, `claimed`, `opened` or `assigned`), and `you` whether that session is the caller. It names no owner id, owner handle or session id. A read never claims a document, so calling the tool changes no owner. It is about the document, not any record, so it is sent whatever the filters leave, an empty `annotations` included.

`anchor` is present on an individual annotation **only when its CRDT anchor is untrustworthy** ([#1764](https://github.com/bloknayrb/tandem/issues/1764)): `"degraded"` means the anchor no longer describes this text and the `range` shown is the last one the server trusted, `"failed"` means the anchor resolved inverted. It is absent on every healthy refresh, so its absence is the normal case and carries no information.

`byLocalModel: true` is present on an annotation or reply **only once local models are on** (`BYO_MODELS_ENABLED`, from v0.32.0), and only on a `claude`-authored record the user's local model wrote (its `agentIdentity` stamp, which is itself never sent). It is a hint, not proof: anything that can write to the editor can add or remove the stamp (#1123, ADR-039 item 31).

`resolvedBy` (`"user"` or `"claude"`; absent means the user) records who resolved a record. `acceptedReplyId` and `priorSuggestedText` (#2360) are present only while a record stays accepted through a reply's proposal: `acceptedReplyId` names the reply whose replacement was applied, and `priorSuggestedText` holds the record's own `suggestedText` from before (`null` when it had none), which an Undo gives back.

---

### tandem_resolveAnnotation

Withdraw one of Claude's own annotations, or record a dismissal. **Accepting
Claude's own work is the user's decision and is refused here** (#1770).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | yes | Annotation ID |
| `action` | enum | yes | `accept` or `dismiss` — `accept` is refused on Claude's own record and on any record carrying `suggestedText` |
| `documentId` | string | no | Target document ID. Omit it to use the open document that holds this annotation id (the active document when none does); if the id is Claude-facing in more than one open document the call is refused with `INVALID_ARGUMENT` and `details: { reason: "ambiguous-document", documentIds }` (#2187, PR #2225 review). The success payload names the `documentId` it acted on. The lookup applies no Solo hold, deliberately, matching the explicit-`documentId` form. |

**Returns:**
```json
{ "id": "ann_1710936000000_a1b2c3", "status": "dismissed", "documentId": "report-a1b2c3" }
```

**Who may accept.** Accepting is the act of agreeing to a proposal, and the only
party who can agree to Claude's proposal is the user. Two cases are refused with
`ACCEPT_REFUSED`:

- **Claude's own annotation.** Use `dismiss` to withdraw it — that is what a
  change of mind looks like. A record Claude resolves is stamped
  `resolvedBy: "claude"` and is deliberately **excluded from `userResponses`** on
  the next `tandem_checkInbox`, so Claude never reads its own withdrawal back as
  the user's verdict.
- **Any annotation carrying `suggestedText`.** An MCP accept flips a status field
  and applies no text; the replacement lands only when the user accepts it in the
  editor, or via `tandem_applyChanges`. Accepting one over MCP would leave the
  document unchanged while the card claimed the suggestion had been taken.

Everything else goes through. Dismissing a **user-authored** comment closes a
thread rather than claiming agreement, and **accepting** one that carries no
`suggestedText` is permitted too — there is no proposal of Claude's to agree to,
and it is the only way an imported Word comment can be closed over MCP. Both are
stamped `resolvedBy: "claude"` and both stay out of `userResponses`, so the
record never reads back as the user's own decision.

---

### tandem_removeAnnotation

Delete an annotation and its whole reply thread permanently. Prefer `tandem_resolveAnnotation` unless the annotation should leave no trace. Records private to the user (notes, private comments, the user's highlights) are refused with `INVALID_ARGUMENT`. There is no undo.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | yes | Annotation ID |
| `documentId` | string | no | Target document ID. Omit it to use the open document that holds this annotation id (the active document when none does); if the id is Claude-facing in more than one open document the call is refused with `INVALID_ARGUMENT` and `details: { reason: "ambiguous-document", documentIds }` (#2187, PR #2225 review). The success payload names the `documentId` it acted on. The lookup applies no Solo hold, deliberately, matching the explicit-`documentId` form. |

**Returns:**
```json
{ "removed": true, "id": "ann_1710936000000_a1b2c3", "documentId": "report-a1b2c3" }
```

---

### tandem_editAnnotation

Edit the content of an annotation Claude authored. Only pending annotations can be edited; a user-authored or imported record returns `NOT_OWNED` (#1770).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | yes | Annotation ID |
| `content` | string | no | New comment/note text |
| `reason` | string | no | Alias for content (legacy compat) |
| `newText` | string | no | Sets the `suggestedText` field on a comment (replacement proposal) |
| `documentId` | string | no | Target document ID. Omit it to use the open document that holds this annotation id (the active document when none does); if the id is Claude-facing in more than one open document the call is refused with `INVALID_ARGUMENT` and `details: { reason: "ambiguous-document", documentIds }` (#2187, PR #2225 review). The success payload names the `documentId` it acted on. The lookup applies no Solo hold, deliberately, matching the explicit-`documentId` form. |

**Returns:**
```json
{ "id": "ann_1710936000000_a1b2c3", "content": "Updated: ...", "suggestedText": "replacement text if set", "editedAt": 1710936500000, "documentId": "report-a1b2c3" }
```

**Errors:** `NO_DOCUMENT` (document not found), `NOT_OWNED` (the annotation was
authored by the user), `NOT_FOUND` (annotation not found), `ANNOTATION_RESOLVED` (annotation no longer pending). `newText` additionally
carries Critical Rule 6's heading screen (#1626): a replacement is refused with
`INVALID_ARGUMENT` when the annotation's **live** span overlaps heading markup — including in its
interior, which the plain-comment arm legally allows at creation — or when that span no longer
resolves in the document. A body-only edit (`content` / `reason`) is never screened.

**Example:**
```
tandem_editAnnotation({
  id: "ann_1710936000000_a1b2c3",
  content: "Updated: This figure is actually correct per the latest revision"
})
```

**Notes:**
- **Only Claude's own annotations can be edited (#1770).** A user-authored card
  is the user's text; rewriting it would silently put words in their mouth, and
  the editor shows no authorship change. Editing one returns `NOT_OWNED`.
- At least one of `content`, `reason`, or `newText` must be provided.
- `reason` is an alias for `content` — if both are provided, `content` takes precedence.
- Only pending annotations can be edited — accepted or dismissed annotations return an error.
- Sets `editedAt` timestamp on the annotation. The editor shows an "(edited)" indicator.
- `newText` sets the `suggestedText` field directly on the annotation, turning a plain comment into a replacement suggestion (or updating an existing one).

---

### tandem_annotationReply

Reply in the thread of a pending comment: one Claude authored, or one the user shared with Claude, where the user reads the answer to their comment (#2360). Promoted notes and promoted Word comments are stored as user comments, so they take replies too. An imported record and a user's highlight return `NOT_OWNED` (#1770).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `annotationId` | string | yes | The annotation ID to reply to |
| `text` | string | yes | Reply text |
| `suggestedText` | string | no | A refined replacement proposal, over the **parent annotation's** range (#1626). A reply has no range of its own. |
| `inProgress` | boolean | no | Marks the reply as an acknowledgement ("I'm on it"): it answers nothing, and the thread still waits for the answer. Refused with `INVALID_ARGUMENT` alongside `suggestedText`. |
| `documentId` | string | no | Target document ID. Omit it to use the open document that holds this annotation id (the active document when none does); if the id is Claude-facing in more than one open document the call is refused with `INVALID_ARGUMENT` and `details: { reason: "ambiguous-document", documentIds }` (#2187, PR #2225 review). The success payload names the `documentId` it acted on. The lookup applies no Solo hold, deliberately, matching the explicit-`documentId` form. |

**Returns:**
```json
{ "replyId": "reply_1710936500000_x1y2z3", "annotationId": "ann_1710936000000_a1b2c3", "documentId": "report-a1b2c3" }
```

**Errors:** `NO_DOCUMENT` (document not found), `NOT_FOUND` (annotation not found, or a user comment the Solo hold keeps from Claude, the answer a read gives), `NOT_OWNED` (an imported record or a user's highlight; its message names `tandem_comment` as the remedy), `NOT_DOC_OWNER` (another session holds the document, or already answered the thread's latest user reply: `reason: "answered"`; see the error table), `ANNOTATION_RESOLVED` (annotation already resolved), `INVALID_ARGUMENT` (the parent is a highlight Claude authored, or a private note / private comment, the reply text or `suggestedText` is over the length limit, `inProgress` was sent with `suggestedText`, or a `suggestedText` was sent on a parent whose live span overlaps heading markup -- arms of one code in `describeReplyWriteRefusal`). `NOT_OWNED` and the ADR-027 refusals are answered *ahead* of the heading check, which is the runtime order: the range layer never speaks about a record Claude was not allowed to touch.

**Example:**
```
tandem_annotationReply({
  annotationId: "ann_1710936000000_a1b2c3",
  text: "Good point — I'll revise the wording in the next edit."
})
```

**Notes:**
- **Claude answers a user's comment inside its thread (#2360; ADR-054's 2026-11-26 amendments).**
  This replaced answering it in chat (#1770's rule, which kept Claude to threads it started). The
  parent must be a pending, Claude-facing comment: a user's shared (outbound) comment, promoted
  notes and promoted Word comments included, or one Claude authored. A private note or private
  comment still answers `INVALID_ARGUMENT` (ADR-027), an imported record and a user's highlight
  `NOT_OWNED`, and a user comment the Solo hold hides `NOT_FOUND`, as a read does. The user's own
  replies inside Claude's thread are unaffected, as is the user replying in their own note thread
  (#1000). `tandem_editAnnotation` still refuses a user's card: the text stays theirs.
- **`inProgress` and what a reply answers.** An `inProgress` reply is an acknowledgement and
  answers nothing. A final reply records, server-side only, which of the thread's entries it
  answers: the user's comment at its current version and the user's replies that this session's
  polls were handed and acknowledged. `tandem_checkInbox` no longer hands out an answered entry,
  even after the document passes to another session; a user edit to the comment, or a new user
  reply, re-opens the thread. A comment answered in chat or by an edit is not seen as answered.
  The record of what a reply answers never reaches `tandem_getAnnotations`,
  `tandem_exportAnnotations` or the reply event, and an `inProgress` reply is not written into a
  `.docx`.
- **On a build with multi-session ownership off** (`OWNERSHIP_ENABLED`), the tool keeps #1770's
  rule: a user-authored parent returns `NOT_OWNED`, whose message names `tandem_reply`, and the
  description and schema carry no `inProgress`.
- Replies are threaded under the parent annotation. The editor renders them as a conversation.
- Only pending annotations accept replies — resolved annotations return `ANNOTATION_RESOLVED`.
- The reply author is set to `"claude"` when called via MCP.
- **`suggestedText` proposes over the parent's range, and accepting it SUPERSEDES the parent's own
  `suggestedText` (#1626).** There is no archive of the original proposal — a refined proposal
  replacing the first is the point of the feature, and the stored field must be what was applied or
  Undo declines "text changed" on every reply accept. The user accepts it in the editor; an MCP
  accept still applies no text.
- **The heading check runs against the parent's LIVE span**, resolved through its CRDT anchor, not
  the offsets stored at creation — a stored suggestion is a rewrite deferred to Accept, and Accept
  rewrites the live span (Critical Rule 6's interior term, #1766). The `/api/annotation-reply` twin
  gains nothing: it calls `addUserReply`, the user's unguarded entry, which cannot carry a
  suggestion at all.

---

### tandem_exportAnnotations

Export the annotations Claude can see — the same records `tandem_getAnnotations` returns — as a formatted summary. Useful for review reports.

The markdown lists each item's status (pending, accepted or dismissed), quotes its text in the same coordinates as `tandem_getTextContent` (heading prefixes included), and nests under each comment the replies Claude can see — the same set as the JSON `replies`. Private replies (any `private` flag but `false` or absent), replies whose author is not `user` or `claude`, replies on private parents and Solo-held user replies are left out.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `format` | enum | no | `markdown` (default) or `json` |
| `documentId` | string | no | Target document ID (defaults to active document) |
| `writeToDisk` | boolean | no | Also write the export to a sharable sidecar next to the document (`<docPath>.annotations.{json\|md}`). Overwrites any existing sidecar. |
| `outputPath` | string | no | Custom sidecar path for `writeToDisk` — a file path, or an existing directory the default filename is appended to. Must be **absolute** (a relative path would silently resolve against the server's CWD), and UNC / extended-length / device-namespace prefixes are rejected. The final filename must end in `.annotations.md` or `.annotations.json`, matching `format`; the destination **directory** is unrestricted ([#1654](https://github.com/bloknayrb/tandem/issues/1654)). |

Markdown inside a comment, reply or suggested text leaves Tandem as it was written, in both formats ([#2053](https://github.com/bloknayrb/tandem/issues/2053)). The markdown export is itself Markdown, so `**bold**` in a comment displays as bold in anything that renders the file, and lists stay nested under their comment. The JSON carries the stored source for the reader to render. Nothing is converted or stripped.

[Solo mode](glossary.md#solo-mode) applies here: while Solo is on, held comments and replies are withheld from the export and the count is disclosed as `heldFromExport` rather than being silently omitted.

Once local models are on (from v0.32.0), a `claude`-authored record or reply the user's local model wrote carries `byLocalModel: true` in the JSON (derived as in `tandem_getAnnotations`), and the markdown labels it "Local model" instead of "Assistant" — never the model's display name. While local models are off, neither appears.

An item whose CRDT anchor is untrustworthy carries the same `anchor` field as in `tandem_getAnnotations` ([#1823](https://github.com/bloknayrb/tandem/issues/1823)): `"degraded"` or `"failed"` in the JSON (response and sidecar), and an `Anchor: Degraded — …` or `Anchor: Failed — …` line under the item's status in the markdown. The quoted text and `textSnippet` then come from the last range the server trusted (for `failed`, the last one stored), so they may no longer be what the comment was written about. It is absent on every healthy refresh, so its absence is the normal case. Every record's range is refreshed before filtering, as for `tandem_getAnnotations`, but the field is emitted only for the records already in the export, after the privacy and Solo filters, and never for replies.

The sidecar and the response carry `heldFromExport` and `privateExcluded` as **two separate floors** — the first counts what the Solo hold withheld, the second what ADR-027's audience gate withheld before it (#1619/#1710) — and both are absent when zero. Neither count appears in the markdown text.

**Errors:** `INVALID_PATH` — `outputPath` is relative, carries a UNC / extended-length / device-namespace prefix, contains a colon in the filename (NTFS alternate data stream), or names a file whose suffix is not `.annotations.md` / `.annotations.json` matching `format`. `FILE_NOT_FOUND` — the destination directory does not exist.

**Returns (markdown):**
```json
{ "markdown": "# Document Review\n\n## Highlights\n...", "count": 5 }
```

With `writeToDisk`, both forms also carry `writtenPath`, the absolute path of the sidecar that was written.

**Returns (json):**
```json
{ "annotations": [ { ...annotation, "textSnippet": "...", "anchor": "degraded" } ], "count": 5 }
```

---

## Apply Tools

### tandem_applyChanges

> **Ships dark ([ADR-053](decisions.md#adr-053-docx-ships-dark)).** Not registered in a release build, because `.docx` support is out of the live build for now. This entry documents the tool as it behaves with `.docx` enabled.

**EXPERIMENTAL** (#1754). Apply all accepted suggestions back to the `.docx` file as tracked changes. The original file is backed up before modification. It refuses any document whose flat text it cannot reproduce from `word/document.xml` — some Word documents are a known limitation, and that refusal arrives as `INTERNAL_ERROR`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `documentId` | string | no | Target document ID (defaults to active document) |
| `author` | string | no | Attribution for tracked changes (defaults to `"Tandem Review"`) |
| `backupPath` | string | no | Override backup file path (defaults to `{name}.backup.docx`) |

**Returns:**
```json
{
  "applied": 5,
  "rejected": 1,
  "rejectedDetails": [{"id": "ann-xyz", "reason": "..."}],
  "backupPath": "C:\\Users\\you\\docs\\report.backup.docx",
  "outputPath": "C:\\Users\\you\\docs\\report.docx",
  "pendingWarning": "3 annotations are still pending review",
  "commentsResolved": 2
}
```

**Errors:** `NO_DOCUMENT` (document not found), `NO_SUGGESTIONS`, `FORMAT_ERROR` (not a `.docx` file), `INVALID_PATH` (an upload or scratchpad source, a UNC `backupPath`, or a symlinked `backupPath`), `FILE_NOT_FOUND` (the `backupPath` directory does not exist), `BACKUP_FAILED`, `READ_ONLY`, `EXTERNAL_CONFLICT`, `FILE_MODIFIED`, `SOURCE_MISSING`, `RELOAD_IN_PROGRESS` (a concurrent Y.Doc reload/swap mid-apply -- retry), `FILE_LOCKED` (`EBUSY`, or `EPERM` from a syscall other than `open`), `PERMISSION_DENIED` (`EACCES`, or `EPERM` from `open`), `INTERNAL_ERROR` (the flat-text mismatch above -- the experimental caveat). A licence refusal never reaches this tool: it is refused at the `/mcp` handshake (see `LICENSE_REQUIRED` above).

**Example:**
```
tandem_applyChanges({ author: "Claude Review" })
```

**Notes:**
- Document must be `.docx` format (`FORMAT_ERROR` otherwise).
- Document must be a local file, not uploaded (`INVALID_PATH` for `upload://` paths).
- At least one accepted suggestion is required — returns an error if none exist.
- Applies changes as Word tracked revisions (`<w:ins>`/`<w:del>`), not silent edits. Reviewers in Word see the changes as tracked changes they can accept or reject.
- Creates a backup of the original file before modifying. Override the backup path with `backupPath`.
- Warns if pending annotations remain (`pendingWarning`), but does not block the operation.
- Word comments that overlap applied suggestions are marked as resolved (`commentsResolved` count).
- Individual suggestions can be refused while the rest apply — `rejectedDetails` carries the reason per annotation id. Beyond a stale `textSnapshot` and an overlapping range, a suggestion is refused when it would take a tab, line break or symbol with it, when the run it would rewrite carries more than one text segment (whole `<w:r>` runs are rewritten, not offset ranges, and only the first segment is recorded in the deletion), and when its text sits inside — or its span merely crosses — a `<w:hyperlink>`, a `<w:ins>` or another nested run, which this path does not edit.

---

### tandem_restoreBackup

Restore a document from a backup. Tandem keeps two kinds of snapshot under `{APP_DATA}/doc-backups/`, up to 3 of each per document, plus the run's first disk snapshot, which is never pruned while the server runs, and the snapshot a restore is reading, which that restore's own prune skips (so a document can briefly hold five disk-kind snapshots) ([ADR-057](decisions.md#adr-057-undo-not-ask-keep-unsaved-edits-a-claude-action-discards)): `disk` — the document's on-disk bytes, copied before its first overwrite each server run and before every restore through this tool (`.md`/`.txt` verbatim text, `.docx` verbatim binary — byte-identical; for a `.pmd`, the whole file before the first save writes it); and `unsaved` — unsaved edits that `tandem_open` with `force`, a restore or `tandem_close` discarded (`.md`/`.txt`, as the next autosave would have written them, and a `.pmd`'s body as Markdown). Call without `backup` to list the available snapshots (newest first), then call again with `backup` set to a snapshot name to restore it. **A `.pmd` restore never writes the file** (`documents/pmd-restore.ts`): it puts the backup's text into the open document, which stays unsaved, and the file changes only when it is saved; no disk snapshot is taken for it.

- **`.docx` sidecar** — the list also includes the `{name}.backup.docx` sidecar written by `tandem_applyChanges`, listed last (after the snapshots, and never re-sorted among them); restore it by name like any snapshot. When a sidecar is listed, `message` gains the sentence "The {name}.backup.docx sidecar is listed last and is not a Tandem-managed snapshot." — it is omitted when there is none, so a `.md`/`.txt` list never names a file that cannot exist. Calling without `backup` never restores anything, on any format.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `documentId` | string | no | Target document ID (defaults to active document) |
| `backup` | string | no | Snapshot filename to restore. Omit to list available snapshots. |

**Returns (list mode — `.md`/`.txt` without `backup`):**
```json
{
  "filePath": "/home/user/docs/thesis.md",
  "backups": [
    { "name": "thesis-20260609-141500-ab12cd34.md", "timestamp": "2026-06-09T14:15:00.000Z", "size": 18234, "kind": "disk" },
    { "name": "thesis-20260609-140200-9f8e7d6c-unsaved.md", "timestamp": "2026-06-09T14:02:00.000Z", "size": 18190, "kind": "unsaved" }
  ],
  "message": "Snapshots listed newest first. Call tandem_restoreBackup again with `backup` set to one of these names to restore it."
}
```

**Returns (restore mode):**
```json
{ "message": "Restored thesis.md from backup thesis-20260609-141500-ab12cd34.md.", "restoredFrom": "…/doc-backups/<hash>/thesis-20260609-141500-ab12cd34.md", "filePath": "/home/user/docs/thesis.md" }
```

When the restore discarded unsaved edits, the response also carries `backupKept: { name, timestamp }` and `backupKeptNote`, as `tandem_open` does.

**Errors:** `FILE_NOT_FOUND` if no backup exists for the document (or the named snapshot doesn't exist); `FORMAT_ERROR` for unsupported formats; `INVALID_PATH` for upload-source and scratchpad documents (list and restore mode alike), or when the named `.docx` sidecar is not a plain file Tandem could have written — a symbolic link, or a FIFO / directory / device node wearing that name (the sidecar is opened `O_NOFOLLOW|O_NONBLOCK` and the open handle is `fstat`ed, so a planted FIFO is refused rather than blocking the read forever); `READ_ONLY` for read-only documents; `RELOAD_IN_PROGRESS` when a concurrent reload holds the per-document guard; `BACKUP_FAILED` when the document has unsaved edits Tandem could not keep a backup of (nothing was written); `FILE_TOO_LARGE` when the backup is over the 16 MB file limit or would be too large to keep in sync (#1982), checked before anything is kept or written.

**Notes:**
- `.docx`: the `{name}.backup.docx` sidecar restores through the same reload lifecycle as a snapshot (#1768) — `readOnly` is honoured, the pre-restore bytes are snapshotted first, and the watcher's self-write filter is armed. It used to be a private copy-back on the no-`backup` call that took none of those. The sidecar is not deleted after restore — you can restore multiple times. `POST /api/backups/restore` accepts the sidecar name too; `GET /api/backups` still lists snapshots only (the editor's Version history therefore shows no sidecar row; `.docx` ships dark, ADR-053).
- `.md`/`.txt`: the restore routes through the file-watcher reload lifecycle — the open document reloads in place, annotations are preserved and re-anchored, and Tandem's own write is not misread as an external edit. The pre-restore on-disk bytes are snapshotted first, so a restore is itself reversible: on every restore through this tool and through the editor's Version history (`POST /api/backups/restore`). Unsaved edits the tool's restore discards are kept before that snapshot (so a refusal writes nothing) and then marked newest, so they list first.
- The editor's Version history (command palette: "Version history: restore a backup…"; the kept-edits banner's and the activity tray's View) is a client of the same machinery (`GET /api/backups` + `POST /api/backups/restore`). It lists every snapshot and restores the one the user picks. Its restore keeps the document's unsaved edits first, like this tool's (ADR-057, PR 2), but never records them in `kept-unseen.json`, so they raise no banner; it answers `404 FILE_NOT_FOUND` with editor wording for a snapshot gone since the list loaded, and `409 BACKUP_FAILED` when they cannot be kept; the user may then restore anyway (`discardUnsavedEdits: true`).
- `GET /api/backups` also returns `keptNotice`: the `unsaved` snapshots a Claude action kept that the user has not dismissed (`{timestamp, names}` or `null`), which drives the editor's kept-edits banner. `POST /api/backups/acknowledge` records a dismissal in the document's `kept-unseen.json`. A restore of a kept snapshot, by Claude or in the editor, counts as seen too.

---

## Navigation Tools

### tandem_search

Find every occurrence of `query` in the document's flat text and return each match's `[from, to)` range and text. Matching is case-insensitive in both literal and regex mode. A result can be partial: it carries `truncated: true` at 10,000 matches or when a regex search times out.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | yes | Text to find (literal unless `regex: true`) |
| `regex` | boolean | no | Treat query as regex (default: false) |
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns:**
```json
{
  "matches": [
    { "from": 42, "to": 55, "text": "$12.4 million" },
    { "from": 180, "to": 193, "text": "$12.4 million" }
  ],
  "count": 2,
  "truncated": true,
  "reason": "timeout"
}
```

`truncated` and `reason` appear only when the result is **partial** -- either the
10,000-match cap (`"cap"`) or the search deadline (`"timeout"`). The matches that
came back are real; the set is just incomplete, so don't drive a replace-all from
it. A partial result is not an error, and `count` counts what was returned rather
than what exists.

"Truncated" says nothing about size. The cap bounds the match **count**, not the
bytes: `g` matches never overlap, so the returned text is bounded by the document
rather than by 10,000 of anything -- a 5 MB document searched for `x{500}` returns
10,000 matches, 5,000,000 bytes of `text`, and `truncated: "cap"`. That is no more
than `tandem_getTextContent` would hand you for the same document, so it is not a
new capability, but do not read a truncated response as a small one.

`count` is timing dependent on the regex path. A `regex: true` search runs on a
worker thread with a wall-clock budget, so the same pattern over the same
document can return a different number of matches on a slower machine or a busier
one. Only a search that came back without `truncated` is a complete count.

That worker takes one search at a time with three more queued; a fifth concurrent
`regex: true` call returns `SEARCH_BUSY` rather than waiting. A queued search can
therefore wait several seconds before its own budget even starts -- your client's
tool timeout, not Tandem, is what bounds that wait.

Because the regex search no longer blocks the main thread, the document can be
edited while it runs, and the offsets it returns may already have moved by the
time you read them. Pass a match's `text` as `tandem_edit`'s `textSnapshot` so a
moved range comes back as `RANGE_MOVED` instead of editing the wrong span.

**Errors:** `SEARCH_BUSY` (the regex queue is full, or the server is shutting
down), `FORMAT_ERROR` (the pattern is not a valid regex, or `query` is too long
to compile -- roughly 32,000 characters, on either path).

---

### tandem_resolveRange

Find text and return a safe position range. **Always use this before `tandem_edit`** -- raw offsets can go stale under concurrent editing.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `pattern` | string | yes | Text to find (literal match) |
| `occurrence` | number | no | Which occurrence, 1-based (default: 1) |
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns:**
```json
{ "from": 42, "to": 55, "text": "$12.4 million", "occurrence": 1, "totalCount": 1, "ambiguous": false }
```

`totalCount` is the number of matches of `pattern` in the document (the same matching as the search, including the zero-exact-match space fallback below), `ambiguous` is `totalCount > 1`, and `occurrence` echoes which match was returned. `ambiguous` reflects `totalCount` even when you pass an explicit `occurrence`. When it is `true`, the range is only occurrence N of `totalCount`: pass a longer unique string or an explicit `occurrence`, and check the returned `text` in context before editing or annotating. Matching is **substring** matching, so a short pattern can hit inside a longer string — `"replaceme"` matches inside `"replacement"` (#2114), and a `textSnapshot` taken from that match cannot object because it matches the same substring.

The search prefers an **exact** match and falls back to the same space-separator normalization described under the range errors above, but only when the exact search finds nothing at all (#1622) — so a pattern you typed with an ordinary space still finds a span the document spells with a no-break space, and the returned `text` carries the document's real bytes.

**Errors:** `INVALID_RANGE` if text not found.

---

### tandem_getContext

Read content around a range without pulling the full document.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `from` | number | yes | Start position |
| `to` | number | yes | End position |
| `windowSize` | number | no | Characters of context before/after (default: 500) |
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns:**
```json
{
  "context": "...surrounding text including the selection...",
  "selection": "the selected text",
  "contextRange": { "from": 0, "to": 120 },
  "selectionRange": { "from": 42, "to": 55 }
}
```

**Errors:** `INVALID_RANGE` — the range is validated against the document rather than clamped (`details.reason` as for `tandem_edit`). A zero-length range is accepted here: reading context around a cursor position is a legitimate query.

---

## Awareness Tools

### tandem_getActivity

Check if the user is actively editing and where their cursor is.

**`cursor` is a flat text offset in UTF-16 code units** — the same coordinate system as annotation ranges, and the system `tandem_checkInbox`'s `activity.selectedText` is sliced from. Only a document change *triggers* a write — 200 ms debounced while typing, then again at the `TYPING_DEBOUNCE` typing-clear — but that last write publishes the caret's **live** position, so a caret move made inside the window is still reflected by a write the preceding edit already armed. A **remote** edit — another client, or your own `tandem_edit` — publishes no activity for the user (#1918) but does refresh `cursor` in place, because it moves both the caret and the flat coordinate system the offset is expressed in; `isTyping` and `lastEdit` are carried over untouched, and an absent record stays absent. **That refresh lives in the mounted editor and is 200 ms debounced**, so it is not a property of the record: for a background tab (the editor is unmounted under `{#key activeTab.id}`), a document no browser is showing, or a read taken within ~200 ms of your own `tandem_edit`, `cursor` is the **pre-edit** offset. Unlike `selectedText`, which is checked against the text it recorded (#1997, below), it carries no `textSnapshot`, and `lastEdit` is the write's timestamp rather than the moment of the edit it reports. Use it as a proximity hint; take real ranges from `tandem_resolveRange` or `tandem_search`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `documentId` | string | no | Target document ID (defaults to active document) |

**Returns:**
```json
{
  "active": true,
  "isTyping": true,
  "cursor": 142,
  "lastEdit": 1710936000000
}
```

**Notes:**
- `active` is true if `isTyping`, or the user typed within the last 10 seconds (the `isActive` computation in `tandem_getActivity`'s handler, `src/server/mcp/awareness.ts`).
- `isTyping` is true during active keystroke bursts; the client clears it `TYPING_DEBOUNCE` = 3000 ms after the last keystroke (`TYPING_DEBOUNCE` in `src/shared/constants.ts`).
- `cursor` is a **flat text offset** in UTF-16 code units. Only a document change *triggers* a write, but the write publishes the caret's live position, so a caret moved inside the typing window is still reflected — see above. A remote edit refreshes the offset without touching `isTyping` or `lastEdit` — but only where an editor is mounted, and only after a 200 ms debounce, so a background tab or a read right after your own edit returns the pre-edit offset. `null` when there is no activity.
- The tool returns exactly these four fields: no `selection` and no `documentId`. For the most recent selection, read `tandem_checkInbox`'s `activity.selectedText`, which is sliced from flat offsets, and `activity.selectionAt` for when the user last made it (see the `tandem_checkInbox` note). (Until the registered description was corrected it promised both; the handler never returned either.)
- The no-activity branch returns `active: false`, `isTyping: false`, `cursor: null`, `lastEdit: null` and a `message`. `isTyping` was absent there until it was added alongside the description fix, so an older server returns `undefined` for it on that branch.
- Use this to avoid interrupting the user while they're typing.

---

### tandem_checkInbox

Check for user actions you haven't acknowledged yet -- new comments, chat messages, and responses to your annotations. You cannot tell whether real-time push is reaching you, so poll at a steady cadence: every 2-3 tool calls, after completing any task, between steps, and whenever you pause. Pass back the `cursor` the previous poll returned (`"start"` on the first): items repeat until a later cursor acknowledges them, so a lost response loses nothing, and frequent calls are cheap. An item flagged `alreadyPushed` was also emitted as a real-time event -- if you recognize it and already responded, don't respond twice. Low token cost.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `documentId` | string | no | Limit comments, replies and accept/dismiss responses to one document. Omit it to poll every open document that is yours to answer — the usual call (#2187; scoped by ownership, below) |
| `cursor` | string | no | The `cursor` the previous poll returned, passed back unchanged; `"start"` on the first poll. It acknowledges what that poll returned. Omitted (or `""`), the poll uses the cursor-less contract below (#2064, #2294) |

**Returns:**
```json
{
  "summary": "1 new: 1 comment. 1 accepted. 1 new chat message. The user sees nothing in chat until you reply. When a chat message asks for work, reply with tandem_reply BEFORE starting it: a one-line acknowledgement with replyTo set to that message's id (a channel event's message_id) and inProgress: true. When the work is done, reply again with the result, same replyTo, no inProgress. If one reply fully answers the message, just answer it. If several arrived together, reply to the latest. Skip any you have already answered. If a reply is refused because another session answers that message, do not send it again; do what the refusal says.",
  "hasNew": true,
  "mode": "tandem",
  "modeProvenance": { "source": "client", "connection": "a1b2c3d4", "at": 1710936000000, "value": "tandem" },
  "storeReadOnly": false,
  "userActions": [ { ...annotation, "textSnippet": "...", "documentId": "notes-a1b2c3", "edited": true, "alreadyPushed": true } ],
  "userReplies": [ { "id": "r_...", "annotationId": "ann_...", "author": "user", "text": "...", "timestamp": 1710936000000, "textSnippet": "...", "documentId": "notes-a1b2c3", "alreadyPushed": true } ],
  "userResponses": [ { ...annotation, "textSnippet": "...", "documentId": "notes-a1b2c3" } ],
  "chatMessages": [ { "id": "msg_...", "text": "...", "timestamp": 1710936000000 } ],
  "cursor": "eyJ2IjoxLCJlIjoi...",
  "activity": {
    "documentId": "notes-a1b2c3",
    "isTyping": false,
    "cursor": 142,
    "lastEdit": 1710936000000,
    "selectedText": null,
    "selectionAt": null
  }
}
```

**Inbox scope** (multi-session document ownership, [#2358](https://github.com/bloknayrb/tandem/issues/2358), ADR-054's scope amendment; on since the flip). A poll answers for what is its session's to answer, and where the rest of this section describes the inbox without ownership (as a build with ownership off still behaves, with no `ownership` field in its output schema), these rules win:
- A poll reads only the open documents its session holds, plus the unowned ones it may take now. A default poll reads every open document only when no other session holds one. Another session's document is not read at all, and items on it are never "whoever polls first".
- A poll that is handed items on an unowned document becomes its owner.
- The response gains `ownership: { holding, notYours }`. `holding` lists the documents this session holds after the poll. `notYours` lists the open documents the poll left out because they were not this session's to answer: the named one, or on a default poll every one. The `summary` names them (up to five, counting the rest) or, when it read no document at all, says that nothing open is the session's to answer, with the same take guard the `NOT_DOC_OWNER` refusals carry.
- The summary and `notYours` say no comments, thread replies or accept/dismiss responses on an excluded document were returned, not that nothing about it was: a chat message this session answers can still be about it, and so can a push (a push stream is narrowed by its session id; see `/api/events`).
- **Chat is scoped** (the chat owners PR, ADR-054's chat owners amendment). Each user chat message has one owner: a per-message owner if it has one (set by the first poll that hands it, the first accepted reply to it, an accepted acknowledgement of a message with no open document to claim, or the tab close of its document); else, on an open document, that document's holder; else Tandem's Claude while present. A poll hands a message only to its owner, or to a session that may take it now: one on an open unowned document that the session may claim (the poll then claims the document, cause `"a poll of yours claimed it"`), or a doc-less message, or one on a closed document, with no owner (the poll makes the session its owner). A session with no record is handed no chat. So `chatMessages` holds only the chat that is this session's to answer, and a session can still be handed chat about a document it does not hold only where it owns that message: after a tab close gave it the document's unanswered chat and another session then claimed the reopened document, after it acknowledged or answered one while the document could not be claimed. A cursor's acknowledgement stamps `read` only on chat the session owns or that is already answered. When a document changes holder, its unanswered chat is owed again (written `read: false`, `delivered` removed) to whoever may take it; a session's unanswered per-message chat is owed again when it lapses. Nothing is pushed for these.
- **Chat's handled rule** (the posts PR, ADR-054's posts amendment). A chat message counts as answered only when a final `tandem_reply` (not `inProgress`) names it in `replyTo`, or the server lists it in that reply's `settles`. The batch rule below ("a reply also answers every user message no newer than the one it names ... that a cursor reader provably received") is replaced: the earlier messages of the batch are settled only if they are the replying session's own, either when the reply is accepted (those it had already been handed and confirmed) or at its next poll that confirms the hand-out; another session's received message is never settled by it. An acknowledgement answers nothing: when its message changes owner it is marked superseded and the message is owed again. A poll without a cursor is never handed an answered message either. Messages that were read but unanswered when Tandem restarted are left alone: handed to nobody, owed to nobody, and a reply to one is accepted from any session.
- An excluded active or named document's `activity` is named but empty, because it is not this session's to answer now (another session may hold it, or a write on it, possibly this session's own, is still running), not because it could not be read.
- Acknowledgement covers only the documents in the session's scope, so one session's poll never hides another session's items from a fresh reader.
- **The notice rule** (ADR-054's notice-rule amendment): an accept or dismiss notice handed to the session holding its document is settled once the document leaves that session (another session takes it, the session lapses, the tab is closed), and is handed to nobody again: not the next holder, not this session if it gets the document back, with an old cursor, a fresh one or none. So "Items repeat until acknowledged" and "recovered by polling again with the same cursor" below are false for such a notice: a response carrying it that was lost before the document left the session loses it. A notice no holder was handed (one only pushed, or created while nobody held the document) goes to the next holder. A server restart forgets this, so a settled notice may be handed once more.
- An operation that has been running for 20 seconds no longer keeps its unowned document out of every session's scope.
- **`ownership.changed`** (the change-notice PR, ADR-054's change-notice amendment): `ownership` also carries `changed: [{ documentId, change: "gained" | "lost", cause }]`, always present (`[]` when there is nothing to report). Each entry is a change to which documents this session holds since the last poll that returned it, oldest first, with `cause` one of nine past-tense facts: `"your write claimed it"`, `"a poll of yours claimed it"`, `"a chat reply of yours claimed it"` (since the chat owners PR), `"a chat post of yours claimed it"` (since the posts PR), `"you opened or created it"`, `"another session took it"`, `"its tab was closed"`, `"Tandem stopped counting this session as attached"` and `"Tandem's Claude took it back"` (since #2358 PR 3b-2b4c: Tandem's Claude took the document from this session when a run of it started, or by opening it). `holding` is the truth; `changed` only explains it and may be incomplete (after a restart, after a response lost once it returned, past the most recent 100 entries, when queueing a change failed, and when the session's record was deleted and created again). Claude Code does not show output-schema descriptions to a model (measured with 2.1.332, smoke S7, 2026-11-26), so that sentence is also in `tandem_checkInbox`'s lit description and the shipped skill's Multi-Document paragraph. One list per session, shared by every connection or agent polling as it, drained by the first poll that returns it, cursor or not; a poll naming a `documentId` reports changes on every document. A poll's own claims appear in its own response. Nothing about it is in the cursor. When the session lost a document to another session's open or a tab close and does not hold it now, the `summary` ends with one sentence of facts naming it (`You stopped holding notes.md (another session took it).`), with no instruction; `hasNew` is unchanged by it.

**`localModelAnswersChat`** (#1123, ADR-039 part A2): present, and `true`, only while Tandem chat is set to be answered by a local model (from v0.32.0; a server with local models off never declares it). The poll then returns a fixed status line as its `summary` (`LOCAL_PERIOD_STATUS_LINE` in `src/server/mcp/awareness.ts`: "Tandem chat is set to be answered by a local model, and nothing in Tandem is handed to you while it is. Finish the step you are on and take no new work from Tandem. …"), `hasNew: false` and empty buckets and `activity`, and the cursor as passed (the start cursor if the one passed cannot be read); `ownership` is omitted. It stamps nothing: nothing is acknowledged, marked delivered or read, numbered or claimed, so everything owed before the poll is still owed after it. A later poll stops carrying the field once chat is answered by Claude again. On the first polls after that, a user chat message that was owed to Claude when chat was switched to the local model is handed over as usual, and the `summary` says so in one sentence: "Chat message <id> was sent before Tandem chat was switched to a local model" (or "Chat messages <id>, <id> were …"; when an id is not plain enough to quote, "Some of the chat messages in this poll were sent before …"). Chat sent while the local model answered is never handed to Claude.

**Delivery contract (#2064, #2294).** Pass back the `cursor` each poll returns; start with `"start"`. The cursor is opaque: never build or edit one.
- **Items repeat until acknowledged.** An item is returned on every poll until the caller passes a cursor from a response that held it — that next poll IS the acknowledgement. Under ownership, only while it is in the caller's scope; an accept or dismiss notice is not handed again once its document has left the session (the notice rule, above), and a document that changes hands hands its already-delivered comments and replies again, unmarked, to the session answering it now (except those answered in their thread). A response lost in transit (a dropped connection, a crash, a bridge reconnect) is recovered by polling again with the same cursor, which returns the same items. Before, the server marked items delivered before the response left, so a lost response lost them for the life of the process.
- **Each reader's position is its own.** The server keeps no state per reader: it numbers every item version the first time any poll returns it, and a cursor records how far its holder has acknowledged, plus any item withheld from it (the Solo hold, or a malformed record) that its position has passed. So a second Claude session no longer drains the first one's items: once a session's cursor has covered a document, it is handed every comment, reply and response there, whoever polls first. Its `"start"` poll is the exception: a fresh reader counts what any reader has already acknowledged as seen (below), so what another session acknowledged before this one's first poll of a document is not handed to it. An item that stops qualifying (resolved, deleted, made private, or a Claude annotation whose status the user changed) and later comes back at the same version — the user's Undo, a restore, a record made outbound again — is numbered afresh and handed to every reader again, including one that already had it: a session whose position passed it while it did not qualify would otherwise never get it. Nothing is keyed on `Mcp-Session-Id` or any other transport identity.
- **Chat is stamped `read` when it is acknowledged,** not when it is returned. What a cursor poll stamps on return is `delivered`, which governs nothing about re-delivery: the editor's pickup row reads `read` or `delivered` as "your AI has your message", so a session working on a message for minutes before it polls again does not show "still waiting" or raise the Claude Code offer. `delivered` is dropped when the chat session is restored at startup, since the readers it described are gone; within one run, a response lost in transit still leaves its messages reading "has your message" until the pickup row's ten-minute limit. A chat message real Claude has answered with `tandem_reply` `replyTo` is not returned to any reader again — which keeps chat answered once across concurrent sessions; one answered only by the local-model collaborator still is. Because Claude is told to reply only to the latest of a batch, a reply also answers every user message no newer than the one it names that was handed out at or before it and that a cursor reader provably received: it was handed the message and then passed back the cursor from that very response. Nothing weaker counts — not a response that was only sent (it may have been lost), not a cursor-less return, and not a reader whose position passed the message without handing it over — so such a message is not answered and is handed out again: a duplicate, never a loss. After a restart, only the named message counts.
- **A fresh reader (`"start"`) is handed what no reader has acknowledged yet** — every item not yet returned to anybody, and every item returned but not yet acknowledged — not the whole history of every open document. Items a cursor-less poll returned count as acknowledged.
- **Overflow resolves toward duplicates, never loss.** A cursor that would grow past its size budget is folded into a lower position, which repeats some items. A cursor this server cannot read — malformed, altered, over 8 KB, or minted before a restart — is treated as `"start"`, and the `summary` says so. After a restart that loses nothing: it re-delivers what is still unacknowledged, as a restart always did. A cursor mangled or edited within one server run is a different case: as `"start"` it skips what other sessions have acknowledged, which is one reason never to edit one.
- **Limits.** An annotation whose `editedAt` moves on and later returns to an earlier value is not handed again at the old value to a reader whose position passed it meanwhile (the cursor-less ledger has the same limit). A reader whose position passed an earlier version it was never handed — another session was handed it, then the user edited it while that reader's polls were withholding it (the Solo hold) — is later handed the new version with `edited: true`, though it never saw the earlier one; the item itself still arrives. The cursor is opaque but not secret: it is encoded JSON, and an item another reader was handed that the Solo hold now withholds from you is listed in it by number and document, though the `summary` never counts it. Notes and private records are never numbered. The process-wide numbering grows for the life of the server, like the cursor-less ledger. A reply that settles a batch settles it for every session, so a session whose response carrying an earlier message of the batch was lost is not handed that message again — the same trade a direct `replyTo` already makes. It happens only when another cursor reader passed back the cursor from a response that held the message, so only for a message some model did receive (short of a caller editing its cursor, which the contract forbids).
- **Without a cursor** (other MCP clients, or an installed skill older than this contract) the poll behaves exactly as before: one process-wide ledger, each item returned once to whichever cursor-less caller polls first, chat stamped read on return, and a lost response still loses its items. It returns `cursor: "start"`, so a caller that passes that back moves to the cursor contract on its next poll. Such a caller's returns still reach a cursor reader whose position is below them, while the item still qualifies: for chat, while real Claude has not answered the message — a `replyTo` naming it, or a batch reply that counts it because a cursor reader received it. A cursor-less return never counts as received.

**Every open document, by default (#2187):** with no `documentId` the poll reads every open document in its scope (under ownership, the ones this session holds or may take now; see above), the active one first. Every `userActions`, `userResponses` and `userReplies` item carries the `documentId` it belongs to, so the same imported Word comment open in two files arrives twice, told apart by it. Act on an item by passing that `documentId`: a follow-up without one targets the active document, and a range from one document applied to another lands on the wrong text. When any item comes from a document other than the active one, the `summary` names those files and says so. `activity` describes only the active document, which `activity.documentId` names (`null` when none is active). A document whose pass throws is skipped, named by id in the `summary` and logged to stderr (never its error text in the response, which can carry note content), and the other documents and the chat are still returned. Passing a `documentId` narrows the poll to that one document, with the pre-#2187 behaviour: a throw reaches the error boundary with nothing read. Since the PR #2225 review, three more things hold on both paths:
- **Items are checked before they are marked delivered.** Each comment, response, reply and chat message is validated against its wire schema just before the ledger would stamp it (after the privacy and Solo gates, so a withheld record is never counted). One that fails — a legacy or stale-tab record with, say, a non-string `content` — is left out of the response and NOT marked delivered, logged to stderr once with its document id, a clamped id and the failing field paths only (never its content), and counted in the `summary` ("N item(s) in <file> could not be returned"). It never sets `hasNew`.
- **Nothing is committed until the whole response validates.** The surfaced-item ledgers, the chat `read` stamps and the delivery-round close all happen only after the full response parses against the output schema; if it does not, the call returns an error and the next poll retries everything.
- **The delivery round waits on the documents it was told about.** An annotation forward stays pending while the document it belongs to could not be read at all, and a round held that way is re-timed to its oldest item still undelivered, so later forwards that were delivered neither extend the wait nor hide behind it. A record left out as malformed does not hold it: the summary has just reported it to Claude, and holding would pin the round at `awaiting-poll` for as long as the record stays malformed. A chat forward, or one for a document that was read, closes as before. That is the one global round, which holds while multi-session ownership is off (every release build). With it on (dark, ADR-054's delivery-rounds amendment), rounds are keyed: a poll closes the round of each document it read and put nothing back on, of each chat message it handed or found malformed, and any round with no key; an accepted acknowledgement or final reply closes its message's round; a tab close drops its document's round and Clear chat its messages'; and a change of owner that owes items again and wakes someone for them, or the user reopening a closed document with items owed, opens the round of those items (ADR-054's 3b-2b5 amendment). `/health` still reports one aggregate, and `sincePollMs` is any session's poll, so `awaiting-poll` beside a fresh `sincePollMs` is expected.

On a default poll a background document that produced nothing on its last pass, has not changed since (any transaction on it, deletions included), and was polled under the same Solo/Tandem mode is not re-read. Under the cursor contract the skip is per reader: it holds only for a cursor whose position in that document is at or past the one recorded with nothing withheld, only while no item in that document has been numbered since, and never for a fresh (`"start"`) cursor. The numbering check is what carries a mode round trip: Solo/Tandem lives in the control room, so Solo → Tandem → Solo leaves the document's change counter alone, and in the Tandem interval another caller can be handed an item that the recorded Solo pass hid — a skip would then pass it without holding it. `activity.documentId` names the active document even when its pass failed (its other fields are then empty); it is `null` only when no document is active. When two listed files share a name the summary adds the `documentId`, e.g. `README.md (readme-ab12cd)`. Before #2187 a default poll read only the active document, so a comment on a background tab came back as `No new actions.`, which nothing distinguished from a quiet poll.

**No document open:** the tool never returns `NO_DOCUMENT`. Chat lives in [`CTRL_ROOM`](glossary.md#ctrl_room), not on a document, so with no document open (or a `documentId` that names no open document) it still returns `chatMessages`, `mode`, `modeProvenance` and `storeReadOnly`, with `userActions` / `userResponses` / `userReplies` empty and every `activity` field `false`/`null`. The `summary` then leads with `No document is open.` (or names the unknown id), and carries no advice to call `tandem_open`: Tandem's Claude opens a document only when the user asks. An empty-string `documentId` is treated as omitted. Before this, the tool refused with `NO_DOCUMENT` ahead of the chat read, so a chat sent with every tab closed never reached the supervisor's Claude.

**Notes:**
- Each annotation is returned until it is acknowledged, then not again to that cursor -- edited annotations re-surface with `edited: true`, which is per reader: it means an earlier version reached *your* cursor — or, for a `"start"` cursor, that some session acknowledged an earlier version. (Without a cursor, each annotation is surfaced once to all cursor-less callers together.)
- `userActions`: new or edited user comments. User notes and highlights never surface here (ADR-027) — and since #1619 neither does any record whose stored `audience` is not `outbound`, on either bucket, matching the channel.
- `userResponses`: the **user's** accept/dismiss decisions on Claude's annotations. A record Claude resolved itself carries `resolvedBy: "claude"` and never appears here — reading one's own withdrawal back as a verdict is how a dismissal became "the user rejected it" (#1770). The ledger keys a Claude-authored record on `(id, status)`, so a decision made after an Undo is a fresh entry rather than a silently deduped one.
- **Channel push never suppresses an inbox item.** An item is always returned; when it was also handed to a real-time consumer it carries `alreadyPushed: true` (`userActions` and `userReplies` only -- `userResponses` never carries the flag). The server can observe that it pushed an event to a consumer, but not that any model received it: an attached channel shim whose host never negotiated the channel accepts the notification and discards it. The flag is advisory in **both** directions -- it can be set for an item no model saw, and it is dropped once the event leaves the channel buffer, so its absence is not evidence the item wasn't pushed. (Buffer eviction is size- and age-triggered but runs only when a *later* event is pushed -- there is no timer -- so on a quiet document the flag can outlive the nominal 60s age bound by an unbounded margin. Ids are also process-global rather than per-document; the same imported Word comment promoted in two files shares one id.) Never skip an item on the strength of this flag. (This was previously a suppression, which silently dropped user comments and replies for any client without a working channel -- the default configuration.)
- `chatMessages`: *user* messages from the ChatPanel sidebar you have not acknowledged (without a cursor: the *unread* ones, which returning stamps read). Each entry has `id`, `text`, `timestamp`, and optionally `documentId` (the document that was active when the message was sent), `anchor` (a text selection the user attached) and `replyTo`. **There is no `author` field** — the stored `ChatMessage` carries one, but it is used as the filter (`author === "user"`) and then dropped, along with `read` and `agentIdentity` (the "Bucket 3" chat block in `tandem_checkInbox`, `src/server/mcp/awareness.ts`; the output schema omits it too — `inboxChatMessageSchema` in `src/server/mcp/output-schemas.ts`). Every entry is a user message by construction.
- `activity.cursor` here is the same **flat text offset** (UTF-16 code units) as `tandem_getActivity`'s, the same system `activity.selectedText` beside it is sliced from. Only a document change triggers a write, but the last one (at the `TYPING_DEBOUNCE` typing-clear) publishes the caret's live position — so a caret move can be reflected without any edit. A remote edit refreshes the offset in place, leaving `isTyping` and `lastEdit` alone — in the mounted editor only, 200 ms debounced, so a background tab or an immediate read still carries the pre-edit offset. Use it as a proximity hint rather than a range endpoint.
- `activity.selectedText` is the **most recent non-empty selection**, not necessarily the current one, and `activity.selectionAt` (#1624) is the epoch-ms timestamp of the record it was sliced from — `null` whenever `selectedText` is null, and also when the record carries no numeric timestamp, so `selectionAt: null` does not mean there is no selection. The two come from `Y_MAP_SELECTION`, a different record from the one `cursor`/`isTyping`/`lastEdit` are read from, so the halves of `activity` have independent ages. The editor writes the record after a **150 ms debounce, not the selection dwell** (1 s by default, configurable 500–3000 ms) that gates the `chat:message` selection; a selection made by clicking an annotation card or a chat anchor counts. While the document is the active editor tab, it is **cleared** (a collapsed record, so `selectedText: null`) when the selection collapses — a click, an arrow key, typing — or when a remote edit deletes the selected text. It is **not cleared** when focus leaves the editor, e.g. into the chat panel. **`selectionAt` is when the user last made the selection (#1991):** in the active editor tab, a remote edit that shifts the selected span **or changes its length** updates `from`/`to` and `selectedText` without re-stamping the time. **Only the active tab's editor maintains the record** (it is mounted under `{#key activeTab.id}`), so the editor also stores a fingerprint of the selected text in the server's flat projection, and the inbox reports `selectedText` only while the text at the recorded offsets still matches it (#1997). For a background tab, or a document no browser is showing, an edit that moves or rewrites the selected text therefore makes both `selectedText` and `selectionAt` `null` rather than slicing stale offsets. They also read `null` in the active tab in three cases the mounted editor does not re-record: an edit that rewrites the span in place without moving either end, a change that moves flat offsets but not editor positions (a heading level change, or a paragraph above the selection turned into a heading, shifts the flat text by the prefix), and the ~150 ms between an edit that shifts the span and the editor's debounced re-record. A record saved by an older build carries no fingerprint and reads `null` until the user selects again.
- The audience exclusion on `userActions` / `userResponses` is **silent on the wire**: unlike `tandem_getAnnotations` and `tandem_exportAnnotations`, this tool emits no `privateExcluded` (or `notesExcluded`) counter — `checkInboxOutputShape` declares none (`src/server/mcp/output-schemas.ts:407-453`). Withheld records simply do not appear.
- `mode`: the user's current collaboration mode (`"tandem"` or `"solo"`). In `"solo"` mode, hold annotations and wait for the mode to switch to `"tandem"` before resuming.
- `modeProvenance`: who last wrote the mode key (`client` + an opaque connection tag, `server` + origin tag, `restore`, or `unknown`), when, and what the key read at that moment; `null` before any write is observed. It names the last transaction that *touched* the key, so under a lost concurrent tie it is not necessarily the writer of the reported `mode` -- compare `modeProvenance.value` against `mode`.

---

### tandem_reply

Send a chat message to the user via the ChatPanel sidebar. Session-scoped (lives on `__tandem_ctrl__`, not per-document).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `text` | string | yes | Message text to send |
| `replyTo` | string | no | `id` of the user message being answered (a channel event's `message_id`). An unread user message named here is also marked read, and a message answered this way is not returned by `tandem_checkInbox` again, to any reader — nor is any earlier message of the same batch that some reader provably received (it passed back the cursor from the response that handed the message over; a cursor-less return does not count) (see the cursor notes under `tandem_checkInbox`). |
| `inProgress` | boolean | no | `true` when the reply acknowledges work about to start. The editor shows "Your AI is working on it" under the user's message until a later reply without it arrives. |
| `documentId` | string | no | Document context for the reply. Under ownership, omit it when replying to a message: the reply takes the message's document and a different one is refused; a post without it takes the active document only if this session holds it. Without ownership it defaults to the active document. |

When a chat message asks for work, the expected shape is two replies: an acknowledgement with `replyTo` and `inProgress: true` before starting, then the result with the same `replyTo`. A message one reply fully answers gets just that reply.

When `replyTo` matches no user chat message the reply is still sent, and the result carries a `warning` saying so.

**Returns:**
```json
{ "sent": true, "messageId": "msg_1710936000000_a1b2c3" }
```

**Example:**
```
tandem_reply({ text: "I've finished reviewing the cost section. Two figures need updating.", replyTo: "msg_1710935000000_x9y8z7" })
```

**Notes:**
- Chat messages are stored in `Y.Map('chat')` on the `__tandem_ctrl__` Y.Doc, so they persist across the session but are not tied to a specific document.
- The `documentId` field captures which document was active for context, but the message itself lives on the control channel.
- New user messages appear in `tandem_checkInbox` via the `chatMessages` array.

**Reply acceptance** (multi-session document ownership, [#2358](https://github.com/bloknayrb/tandem/issues/2358), ADR-054's chat owners amendment; on since the flip; a build with ownership off behaves as described above): a reply that names a message (`replyTo` naming a user chat message) is checked against that message's owner (see `tandem_checkInbox`'s inbox scope paragraph), in one step that never waits for a document's other operations ("chat replies always get through"):
- An explicit `documentId` that is not the message's own (any one, for a message that names no document) is refused `INVALID_ARGUMENT`; omit it.
- The owner's reply and acknowledgement are accepted. On an open document nobody holds, a session that may claim it now is accepted and the reply **claims the document** (`ownership.changed` cause `"a chat reply of yours claimed it"`); if the document cannot be claimed now (an operation on it is still running), a session a poll already handed the message is accepted as the message's owner, and any other is refused. A message with no document, or on a closed one, is taken by the first accepted reply. An accepted acknowledgement makes the acknowledging session the message's owner if it had none.
- Anything else is refused `NOT_DOC_OWNER` with `reason: "chat"`, naming the owner (`"The terminal session owner-ab12 answers this message. Do not reply to it."`) or, with no owner to name, saying why without claiming another session answers it. `details` is `{ reason, holder, documentId? }` (`documentId` only when the message names one). A reply to local-period chat is refused too; a not-present Tandem's Claude gets `reason: "not-present"`. A refusal writes nothing at all.
- An accepted reply is stamped with the message's document, or none, never the active one. So a reply to a message never takes the active document.
- **Answered once** (the posts PR): once one session's final reply to a message is accepted, another session's reply or acknowledgement to it is refused `NOT_DOC_OWNER` with `reason: "answered"` (`"The terminal session owner-ab12 already answered this. Do not answer it again."`), whoever owns it now.
- **Posts** (the posts PR): a `tandem_reply` with no `replyTo`, or whose `replyTo` names no message, is a post, decided in the same one step. With a `documentId` naming an open document: accepted when this session holds it; on a document nobody holds, accepted, and the post **claims it** (`ownership.changed` cause `"a chat post of yours claimed it"`) unless an operation on it is still running; refused `held`, `claimed` or `default` when another session holds it, and `lost` when this session lost it. Without a `documentId` it is stamped with the active document only if this session holds it, and otherwise is a post about no document (it never claims the active tab), accepted unless Tandem's Claude is present and answering such chat, when it is refused `post`. A `documentId` naming a document that is not open counts as no document, and the post keeps it as its stamp. So "defaults to active document" is false for a post too. A post answers nothing. A session with no record is refused every post. Every refusal says nothing was sent and how to tell the user in its own conversation instead.
- **Forged values** (the posts PR): with ownership on, a change an editor tab makes to the chat other than adding its own user message (`author: "user"`, `read: false`) is undone by the server, so no tab can mark a message answered or read.

---

## Diagnostics Tools

### tandem_diagnostics

Read connection and boot health as a structured report: Node version, `.mcp.json` / `~/.claude.json` registration, port probes (3478 WebSocket + 3479 MCP HTTP), the `/health` endpoint, and the SSE event stream. Wraps the same `runDoctor()` collector that backs `GET /api/diagnostics`, but rides the MCP transport — so an MCP-connected agent (including a Cowork VM that **cannot** reach `localhost:3479`, see [ADR-023](decisions.md)) can self-diagnose a broken connection without a loopback HTTP round-trip it may not be able to make.

Read-only and takes **no parameters**. Like every MCP tool it is unreachable while Tandem is unlicensed, because the `/mcp` handshake is refused (#1521); `tandem doctor` and `GET /api/diagnostics` stay available regardless, and doctor reports the licence state as its own row.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| _(none)_ | | | |

**Returns** (the cwd-filtered `DoctorReport` plus runtime environment fields — identical payload shape to `GET /api/diagnostics`, advertised via `outputSchema`):
```json
{
  "ok": true,
  "crashed": false,
  "failures": 0,
  "warnings": 1,
  "summary": "1 warning(s) — Tandem should work, but check the items above.",
  "error": null,
  "results": [
    { "check": "health", "status": "pass", "message": "MCP HTTP /health responded", "data": { "port": 3479, "hasSession": true } },
    { "check": "user-mcp-config", "status": "warn", "message": "No active MCP session — Claude Code hasn't connected yet", "fix": "Restart Claude and run /mcp" }
  ],
  "version": "0.22.1",
  "transport": "http",
  "platform": "win32",
  "arch": "x64",
  "nodeVersion": "v22.13.0",
  "tauriSidecar": true,
  "osRelease": "10.0.26100",
  "osVersion": "Windows 11 Pro",
  "cpuModel": "AMD Ryzen 7 5800X 8-Core Processor",
  "cpuCount": 16,
  "totalMemoryMb": 32768,
  "freeMemoryMb": 6247
}
```

Everything from `osRelease` down is **optional and best-effort** (`collectHostInfo()` in `src/server/mcp/host-info.ts`): `os.cpus()` returns `[]` on some cgroup-restricted hosts and `os.version()` can throw, so any of these keys may be absent. They are deliberately non-identifying — no hostname, username, home path, network interfaces, locale or timezone — because this payload is what "Copy diagnostics" puts on the clipboard and what the Report-a-bug link prefills into a public issue.

**Notes:**
- The five source-checkout-only checks (`node-modules`, `dev-repo`, `npm-staleness`, `mcp-json`, `orphaned-vite`) are filtered out and `ok`/`failures`/`warnings`/`summary` recomputed — they read `process.cwd()`, which is arbitrary for a desktop or npm-global install. (`tandem doctor` on the CLI keeps them; there the cwd is meaningful.)
- The report embeds absolute paths and PIDs in per-check `data` bags — surfaced only over the loopback-gated MCP transport, the same posture that makes `GET /api/diagnostics` loopback-only.
- Use this instead of asking the user to run `tandem doctor` when an MCP call fails unexpectedly.
- Set-aside annotation files (`.corrupt`, `.future`, `.partial`) are reported as counts only: their file names are not listed to MCP or the diagnostics route, because they may hold the user's private notes. `tandem doctor`, run by the user in their own terminal, lists each one (#1980).

---

## HTTP API

In addition to MCP tools, the server exposes REST endpoints on the same port (:3479). These are NOT MCP tools — they use standard HTTP request/response with JSON bodies. The routes below are the ones the editor UI calls for file opening; the index that follows covers the rest.

### Route index

Registered in `src/server/mcp/api-routes.ts` (`registerApiRoutes`), `src/server/models/api-routes.ts` (`registerModelsRoutes`) and `src/server/integrations/api-routes.ts` (`registerIntegrationsRoutes`), plus `/health` and the `/api/wake` upgrade registered in `src/server/mcp/server.ts`. The **Gate** column names what each route holds *beyond* the two path-wide controls every `/api` route gets — `authMiddleware` (Bearer for non-loopback callers) and, since #1320, `enforceLoopbackMutation` (non-GET/HEAD/OPTIONS is loopback-only). "one layer" marks the **six** mutating routes that call neither `assertOriginAllowlisted` nor `assertLoopbackForMutation` and rely solely on that invariant — the review inventory enumerated in [security.md](security.md). It was nine until `save`, `convert` and `apply-changes` each gained `assertOriginAllowlisted` (`src/server/mcp/routes/save.ts`, `convert.ts`, `apply-changes.ts`) to close a simple-request CSRF. Of the six, `rotate-token` is the only one carrying a second layer — it requires a parsed JSON body, which is positive proof a preflight passed; the other five have one layer, not two. `open` and `rotate-token` must **not** be given the origin gate: the Tauri sidecar and the CLI call them without an `Origin` header, and that gate fails closed on a missing one. **Both path-wide controls are `/api`'s alone:** on `/mcp`, `authMiddleware` is mounted but `enforceLoopbackMutation` is **not**, so a token-holding LAN peer reaches every mutating MCP tool below without a loopback check — [#1906](https://github.com/bloknayrb/tandem/issues/1906). **The non-loopback bind ships dark** ([ADR-056](decisions.md#adr-056-the-non-loopback-bind-ships-dark)), so in a release every "non-loopback caller" on this page is unreachable from another machine; the scrubbing and gates are described as they stand, for the re-enable.

| Route | Purpose | Gate beyond the path-wide controls |
|---|---|---|
| `GET /health` | Liveness + version. Auth-exempt, payload scrubbed for non-loopback. | public |
| `GET /api/info` | App metadata for Settings → Help & about. | scrubs non-public fields |
| `GET /api/diagnostics` | `tandem doctor` report + host info. | loopback-only by hand (403) |
| `GET /api/notify-stream` | SSE stream of server notifications. | — |
| `GET /api/mode` · `POST /api/mode/release` | Read / release Solo mode. `POST /api/mode/release` no longer writes the mode key: it answers 409 `MODE_NOT_TANDEM` when the room does not read Tandem, and releases nothing (#1769). A `{"wake": false}` body (#1899, sent by a window that adopted Tandem from another window) clears the held markers without the monitor wake or the Solo-release start-or-wake. | origin + loopback |
| `GET /api/license/status` · `POST /api/license/activate` | License status and activation. | activate: loopback; when an Origin is present, Tandem's own window only (the CLI sends none, #2205), and with no Origin, refused when `Sec-Fetch-Site` names another site (anything but `same-origin` or `none`, #2707), plus a required JSON `license` field. Status: full only to a loopback caller that is Tandem's own window, or sends no `Origin` and no `Sec-Fetch-Site` naming another site (the updater, the CLI, doctor, the npm page's same-origin GET); everyone else, including a page on another local port, gets the scrubbed subset (the grace period's dates and code survive the scrub, #2231) |
| `POST /api/license/deactivate` | Remove this device's license and grace record (#1943). Local only: no seat release. Answers `{ removed, wasUnverifiable?, ...status }`, or 500 `LICENSE_REMOVE_FAILED`. | loopback; when an Origin is present, Tandem's own window only (the CLI sends none), and with no Origin, refused when `Sec-Fetch-Site` names another site (anything but `same-origin` or `none`, #2707), plus a required JSON `confirm: true` |
| `POST /api/open` | Open a file by absolute path. | **one layer** |
| `POST /api/close` | Close a document by id. | **one layer** |
| `POST /api/save` | Save / Save As. | origin (no loopback assert — the path-wide one covers it) |
| `POST /api/rename` | Rename an on-disk file. | origin + loopback |
| `POST /api/upload` | Open uploaded content (no disk path). | **one layer** |
| `POST /api/scratchpad` | New scratchpad tab. | origin + loopback |
| `POST /api/convert` | Convert `.docx` to Markdown. | origin (no loopback assert — the path-wide one covers it) |
| `POST /api/apply-changes` | Write accepted suggestions into a `.docx`. | origin |
| `GET /api/document/raw` | Raw document bytes. | loopback-only by hand |
| `POST /api/document/reload` | Reload the document from disk. | origin + loopback |
| `POST /api/document/window-copy` | What an editor window still held when the server restarted under it (#2837). The body is the state of the window's old Y.Doc (`application/octet-stream`, 64 MiB), read as evidence and never merged into the open document. `part=text` keeps its text as an "unsaved edits" backup, or as a new scratchpad for a document that has no backups; `part=comments` writes the user's own pending comments that never arrived onto the open document, and answers `409 MODE_PENDING` until the window's `mode` matches the server's, so a comment made in Solo is not announced. `404` for `comments` when the document is not open. `503 BUSY` while another copy is being read. The editor's alone. | origin + loopback |
| `GET /api/backups` · `POST /api/backups/restore` · `POST /api/backups/acknowledge` | List / restore snapshots (the Version history); dismiss the kept-edits banner. | origin + loopback on the POSTs; list scrubs paths |
| `POST /api/replay-tutorial` | Settings → Help & about → Replay tutorial (#2605): writes the shipped `welcome.md` text (baked into the server bundle) over the welcome document `welcomePath` names, recreating it if missing, opens it and resets the tutorial seeds to pending. Takes no body. The user's copy is snapshotted first and unsaved edits kept; `409 BACKUP_FAILED` if either can't be, leaving the file's text unchanged (it is still opened and made active); `409 CONFLICT` if `welcome.md` was deleted while its tab is open (the tab holds the only copy), or if the file changed (an autosave) or was deleted during the replay (nothing written; left as saved); `404 NOT_FOUND` / `403 PERMISSION_DENIED` when a missing `welcome.md` can't be recreated because the folder above `sample` is missing or not writable. Answers the open result plus `resetSeedIds`. | origin + loopback |
| `GET /api/document/compare` | The compare view: the document as the next save would write it, beside the file on disk (`against=disk`) or a backup by name; the file read capped at 2 MB, the document at 2M characters (`truncated`). `.md`/`.txt` only (ADR-057 PR 4). | loopback-only by hand |
| `GET /api/pmd/view` | What the editor draws from an open `.pmd`'s other sections: the style's page breaks and number marks (`number-decimal`, `number-group`, `number-minus`), the form's values, the meta's `lang` and the manifest of its checked image assets (`file-io/pmd/assets.ts`). Read from the registered file in the worker, cached until its size or mtime changes; an upload answers the default view, a file past the size cap answers 413 and an unreadable or unparseable one 503 (the editor then keeps the view it has). The editor's alone: no MCP tool or channel route reads it. | loopback-only by hand |
| `GET /api/pmd/asset` | One checked image asset of an open `.pmd`, by the id and version (`v`, a hash of its bytes) the view's manifest named; 404 for any other, for a file that is gone and for a version whose parse failed; 503 for any other failure (a busy parse queue, a file another program holds open, a worker that exited, the last only once per file version), which the editor retries. Its bytes come from the same parse as the view, held in a 64 MB LRU across documents; the type comes from a fixed table, with `nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Content-Security-Policy: default-src 'none'; sandbox; frame-ancestors 'none'`, `X-Frame-Options: DENY` and `no-store`, and a `no-cors` request from another origin (another page's `<img>`, another loopback port included) is refused when the browser sends `Sec-Fetch-*` headers (CORP still withholds the bytes from one that doesn't). A CORS `fetch` from an allowlisted localhost origin is answered, like every `/api` GET. Concurrent requests for one document share one parse. An upload answers 404. The editor's alone. | loopback-only by hand |
| `GET /api/pmd/pages` | An open `.pmd` laid out into real pages (LAYOUT.md) from the file on disk, by the reference implementation's WebAssembly module (`vendor/pmd-web/`, `file-io/pmd/layout-engine.ts`) in its own long-lived worker (`file-io/pmd-pages-worker.ts`, one job at a time, 15 s limit, the module's memory capped at 512 MB). The file's recorded `%PMD:layout` section is removed first, and every image that is not a checked PNG or JPEG (every SVG among them) is replaced by a grey box of the same size. Answers the page count, the page size in points, the page labels, the layout's problems (capped at 100), and `key`, which names this layout; a file past the size cap answers 413, one the engine cannot lay out 422 `CANNOT_LAY_OUT`, any other failure 503. With `live=1&sv=<base64url state vector>` it lays out instead the text a save would write now (the file merged with the editor's unsaved edits; the merge runs in the pages worker, never in the parse queue, so it cannot delay a save), answering `{ behind: true }` until the server's Y.Doc holds every change the vector names, a state vector that does not decode 400, one over 8,000 characters (`MAX_SV_CHARS`) the file's own pages, and the file's own pages with `unmerged: true` when the edits cannot be merged. Every answer also carries `live`, `kinds` (the editor's top-level block kinds the laid-out body loads as) and `hits` (whether its pages carry click targets: off for a reshaping merge and under an external conflict). Answered only to Tandem's own window (`mayReadOwnWindowSetting`), because a layout costs a worker's time. An upload answers 404. The editor's alone. | loopback-only by hand, own window |
| `GET /api/pmd/page` | Page `n` (from 0) of the layout `key` names (the file's, or the document's live one while the file is unchanged since that merge), as SVG inside JSON (`{ svg, hits? }`, never an `image/svg+xml` response), checked line by line against the grammar the module writes (`checkPageSvg`) before it leaves the server. `hits` holds the page's click targets: one row per run of words (`[baseline, firstX, lastX, path]`, numbers only, at most 20,000 a page) and the block paths they name. A `key` the document no longer holds answers 409 and the editor asks for the pages again. Same gate as `/api/pmd/pages`. | loopback-only by hand, own window |
| `GET /api/pmd/pdf` | An open `.pmd` as a PDF, for **Export as PDF** in the Pages view: with `sv=<base64url state vector>` (required, at most 8,000 characters, else 400), the text a save would write now (the file merged with the editor's unsaved edits), with its recorded layout and its `%PMD:comments` section removed and unchecked images replaced as for the pages, drawn by the module's `pmd_pdf` and then checked by `file-io/pmd/pdf-check.ts` before it leaves the worker: an allowlist reader that walks the file from its trailer by role, refuses any key a role does not list, any object the walk does not reach and any cross-reference entry that does not land on an object it read, and allows only `http://`, `https://` and `mailto:` (no `?` or `%`) links written in printable ASCII. Each export runs in a worker of its own (15 s limit), one at a time: a second answers 429 `BUSY`. Answers `{ behind: true }` until the server holds the vector's changes, `application/pdf` with `Content-Disposition: attachment` (no file name), `nosniff` and `no-store`; 422 `PDF_LINKS` with up to three refused targets as `links`, 409 `CANNOT_MERGE` when a save would refuse the edits, 413 past the size cap, 422 `CANNOT_EXPORT` when the engine cannot draw the file or the checker refuses its output, 503 otherwise. Same gate as `/api/pmd/pages`; an upload answers 404. The editor's alone. | loopback-only by hand, own window |
| `POST /api/external-conflict/resolve` | Answer the keep-vs-reload banner. Keep snapshots the version on disk first; Reload keeps the unsaved edits first, answering `409 BACKUP_FAILED` when it can't (then `discardUnsavedEdits: true`, a strict boolean valid only with Reload) (ADR-057 PR 3). | origin + loopback |
| `POST /api/read-only-file/resolve` | Answer the read-only-file prompt (#2273): `overwrite` (POSIX only) or `dismiss`, naming the prompt's `documentId` and `detectedAt`. | origin + loopback |
| `POST /api/pmd/comments` | The user's answer for one open `.pmd`: do the comments made in Tandem go into the file (`{ documentId, answer: "in" \| "out", name }`). Stored for the file in `pmd-comments.json`; the file is saved when the answer is, or was, `"in"`, and the reply carries that save's result. No MCP tool can give this answer. | Tandem's own window + loopback |
| `POST /api/document/make-editable` | The status bar's **Make editable** / **Edit a copy** (#1590): `{documentId}`, required. A read-only file of the user's own becomes editable in place; a `.md` file that came with Tandem, or an uploaded one, opens as an editable scratchpad copy. Answers `{how: "in-place" \| "copy", documentId}`. While the document stays open nothing else clears its read-only flag: not a second open, not `force`, and no MCP tool. | Tandem's own window + loopback |
| `POST /api/annotation-reply` | Post a reply to an annotation. | **one layer** |
| `POST /api/remove-annotation` | Delete an annotation (the browser's Archive). With `highlightToggle: true` (the highlight toggle-off and eraser, #2553; needs `documentId`, optional `expectColor`), the server deletes only a pending, empty user highlight of that color, and answers `200 {data: {removed: false, reason}}` with no toast when the record is `absent`, `changed`, or its document is not open (`no-document`). | **one layer** |
| `POST /api/store/reclaim-lock` | Reclaim the annotation-store lock. | origin + loopback |
| `POST /api/ownership` · `GET /api/ownership/owners` | Multi-session ownership (ADR-054, #2358 PR 5a; on since the flip): registered only while ownership is on; a build with it off answers each as an unknown route. The POST is the user's Release or Assign of a document, `{documentId, action: "release" \| "assign", ownerLabel?}`, at the document's turn in its operation queue: `200 {data: {changed}}` (`false` for a no-op), `404 unknown-document`, `404 unknown-owner`, `409 owner-detached` (the session cannot take a document now), `409 busy` (the queue did not free up within 10 seconds; nothing is queued), `400` for a malformed body. Since PR 5a-2 it also takes `{messageId, action, ownerLabel?}`, the user's Release or Assign of one chat message, synchronously (never `busy`): `200 {data: {changed}}`, `404 unknown-message`, `404 unknown-owner`, `409 owner-detached`, `409 follows-document` (the message follows an open document; use that document's control), `409 answered`, `409 not-controllable` (local-period chat; a message carried over from before a restart may be Assigned, which gives it its first owner, and its Release is a no-op); a body naming both `documentId` and `messageId` is a `400`. Never licence-refused: its AI effect is refused downstream. The GET lists attached sessions and Tandem's Claude while present as `{label, displayKind, holds, canTake}`, `holds` being file names. See [security.md](security.md#who-holds-which-document-and-release-and-assign-multi-session-ownership). | POST: origin + loopback, a JSON object body; GET: loopback-only by hand (403) |
| `GET /api/sessions` · `POST /api/sessions/delete` · `POST /api/sessions/clear` | Session management. | origin + loopback; list scrubs paths |
| `POST /api/rotate-token` | Rotate the auth token. | **one layer** — but not bare: a missing/unparsed JSON body is refused 400 `BAD_REQUEST` (`src/server/mcp/routes/rotate-token.ts:47`), which is positive proof a preflight passed |
| `POST /api/shutdown` | Graceful shutdown. | hand-rolled `isLoopback` (must accept an absent `Origin`) |
| `GET/POST /api/integrations` · `GET /api/integrations/existing` · `GET /api/integrations/first-run-needed` | The setup wizard's saved integrations, the Tandem entries it found in clients' configs, and whether the wizard should open (with the apply nonce); `first-run-needed` also names the clients holding a valid entry an older Tandem wrote (`staleEntryClients`, enum-only, once the boot sweep has settled; #1610). | `POST`: origin + loopback, rotates the nonce; `existing` scrubs `env`/`headers` |
| `POST /api/integrations/apply` | Write the saved integrations into the clients' configs. | origin + loopback + nonce + mutex |
| `POST /api/integrations/walkthrough-confirm` | The v1.0 setup walkthrough's **Keep this setup** (#2198, from the next release; never pending before v1.0). | origin + loopback, a JSON body naming the server version; no nonce |
| `POST/DELETE /api/integrations/secrets/:ref` | Store or remove an integration secret in the OS keychain. There is no read route. | origin + loopback |
| `GET /api/integrations/claude-cli-status` · `POST /api/integrations/install-claude-code` | Whether Claude Code is installed; install it. | status: enum-only answer; install: origin + loopback + mutex, no nonce |
| `GET/POST /api/models` | The models registry (Settings → Models & chat), with an ETag. | POST: Tandem's own window only (exact `Origin`, `src/server/models/own-window.ts`, #2404); GET: own window only while local models are on, LAN-scrubbed |
| `GET/POST /api/models/local-settings` | Whether local models may comment and suggest changes. | loopback; Tandem's own window only |
| `GET/POST /api/models/chat-answerer` | Who answers chat (`claude` or `local`), and whether a local model would answer now. | loopback; Tandem's own window only |
| `POST/DELETE /api/models/secrets/:ref` | Store (`{secret, endpoint}`) or remove a local model's API key, in `model-keys.json` in app data. It is sent only to the origin of the `endpoint` it was saved with. There is no read route. | loopback; Tandem's own window only |
| `GET/POST /api/launcher/*` | Claude launcher status, nonce, relaunch, working directory. | origin + loopback + nonce; relaunch, start-fresh and the deferred start answer 403 `LAUNCHER_UNLICENSED` (with the licence envelope) while Tandem is unlicensed; relaunch with `allowAccountSwitch: true` and settings with `skipSafetyCheck: true` also need Tandem's own window |
| `GET /api/acp/status` · `GET/POST /api/acp/managed-agent` · `GET/POST /api/acp/settings` | The assistant Tandem runs itself (Claude Code or OpenCode, ADR-060), its state and start mode. | status: loopback-readable, error details only for Tandem's own window; the rest: loopback; Tandem's own window only, plus the per-launch token on desktop |
| `POST /api/acp/{start,stop,relaunch,cancel}` · `GET /api/acp/permissions` · `GET /api/acp/permissions/stream` · `POST /api/acp/permissions/decide` | Run that OpenCode and answer its cards. | loopback; Tandem's own window only, plus the per-launch token on desktop; start, relaunch and Allow are refused while Tandem is unlicensed |
| `/api/channel-*`, `DELETE /api/chat` | Channel shim + monitor transport. | carved out of the loopback invariant by name; `POST /api/channel-reply` answers 403 `LICENSE_REQUIRED` while Tandem is unlicensed |
| `/api/wake` | WebSocket upgrade for the self-armed idle watch (ADR-049). | own Origin guard; never reaches Express; refused 403 (JSON body) while unlicensed, and a live socket is closed `4403 LICENSE_REQUIRED` |

The channel routes and `GET /api/events` are documented in [Channel API](#channel-api-real-time-push) below.

`/api/open` and `/api/upload` converge with `tandem_open` in `documents/open.ts`, so the resulting [Y.Doc](glossary.md#ydoc-and-crdt) and [Hocuspocus](glossary.md#hocuspocus) sync behave identically regardless of how the file was opened.

### GET /api/info

Returns app metadata for the client's Help & about page and version indicator. Sensitive fields are omitted for non-loopback callers. `tokenRotatedAt` carries one further condition: it describes the auth token file, so it is emitted only when that file is the running server's token source. A desktop install receives its token from the OS keychain via `TANDEM_AUTH_TOKEN` before the sidecar spawns, so the field is omitted there even for a loopback caller (#1946).

**Response (200) — loopback caller:**
```json
{
  "version": "0.22.1",
  "toolCount": 28,
  "mcpSdkVersion": "1.27.1",
  "transport": "http",
  "storagePath": "C:\\Users\\user\\AppData\\Local\\tandem\\Data\\sessions",
  "tokenRotatedAt": 1710936000000
}
```

**Response (200) — non-loopback caller (public fields only):**
```json
{
  "version": "0.22.1",
  "toolCount": 28,
  "mcpSdkVersion": "1.27.1",
  "transport": "http",
  "bindHost": "127.0.0.1",
  "bindPort": 3479
}
```

| Field | Type | Loopback only | Description |
|-------|------|--------------|-------------|
| `version` | string | no | Running app version (from `package.json`) |
| `toolCount` | number \| null | no | MCP tools registered at startup; `null` if SDK private field shape drifted |
| `mcpSdkVersion` | string | no | `@modelcontextprotocol/server` version, baked at build time |
| `transport` | `"http"` | no | Always `"http"` for HTTP mode |
| `bindHost` | string | no | Present only when the server was given an explicit bind host |
| `bindPort` | number | no | Present only when the server was given an explicit bind port |
| `changelogPath` | string | no | Absolute path to `CHANGELOG.md`; present only when the file exists. Drives the changelog auto-open on upgrade. |
| `workflowsPath` | string | no | Absolute path to the bundled `docs/workflows.md`; present only when the file exists |
| `welcomePath` | string | no | Absolute path to the welcome document (`sample/welcome.md`) that first run opens and `POST /api/replay-tutorial` restores; reported even when the file is missing, since Replay recreates it |
| `licensePath` | string | no | Absolute path to the license text: `LICENSE.txt` in the desktop bundle, otherwise the bare `LICENSE` of a dev checkout or the npm package. Present only when one exists. Settings offers to open it only when the path has an openable extension, because `/api/open` refuses an extensionless file. |
| `storagePath` | string | yes | Absolute path to session storage directory |
| `tokenRotatedAt` | number \| null | yes | Auth token file mtime in epoch ms; `null` if token file absent or unreadable. **Omitted entirely** — not `null` — when `TANDEM_AUTH_TOKEN` supplied the running token, because the file is then not this server's source (#1946). |
| `generationId` | string \| null | yes | Identifies this server run. Browser clients pin it as their Hocuspocus auth token so a tab that survived a restart is rejected instead of CRDT-merging stale state. Loopback-only because Hocuspocus binds `127.0.0.1`, so no one else could use it. |

**Errors:** `403 FORBIDDEN` (Host header is not `127.0.0.1` or `tauri.localhost` — DNS-rebinding protection, narrowed in PR #637)

---

### GET /api/diagnostics

Runs the embedded `tandem doctor` collector and returns the report plus environment metadata. Backs the client's **Settings → Help & about → Copy diagnostics** button.

**Loopback-only, unconditionally** — non-loopback callers get `403` regardless of auth, because the report embeds absolute paths and PIDs. It never contains token material or document content. Home-directory paths are `~`-redacted before they reach the wire (`redactHomePaths`), since this payload also prefills the Report-a-bug issue body; that narrows what leaks into a public issue but does not change the loopback posture. The five source-checkout-only checks (`node-modules`, `dev-repo`, `npm-staleness`, `mcp-json`, `orphaned-vite`) are filtered out of the report with `ok`/`failures`/`warnings`/`summary` recomputed — they read `process.cwd()`, which is arbitrary for a desktop or npm-global install. Concurrent requests share one in-flight collector run (single-flight).

**Response (200):**
```json
{
  "report": { "ok": true, "crashed": false, "failures": 0, "warnings": 0, "summary": "All checks passed. Tandem is ready.", "error": null, "results": [ { "check": "node-version", "status": "pass", "message": "Node.js v22.13.0 (>= 22.12.0 required)" } ] },
  "version": "0.22.1",
  "transport": "http",
  "platform": "win32",
  "arch": "x64",
  "nodeVersion": "v22.13.0",
  "tauriSidecar": true,
  "osRelease": "10.0.26100",
  "osVersion": "Windows 11 Pro",
  "cpuModel": "AMD Ryzen 7 5800X 8-Core Processor",
  "cpuCount": 16,
  "totalMemoryMb": 32768,
  "freeMemoryMb": 6247
}
```

The `osRelease`/`osVersion`/`cpu*`/`*MemoryMb` fields are optional and best-effort — see the `tandem_diagnostics` section above for why, and for what is deliberately excluded.

**Errors:** `403 FORBIDDEN` (non-loopback caller, or disallowed Host header), `500 diagnostics failed` (collector crash — detail goes to the server log, never the wire)

---

### POST /api/open

Open a file by its absolute path on disk. Equivalent to `tandem_open` but callable from the editor UI.

**Request:**
```json
{ "filePath": "C:\\Users\\you\\docs\\report.md" }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `filePath` | string | yes | Absolute path to the file |
| `force` | boolean | no | Reload from disk even if already open (discards unsaved edits and the session; annotations are kept and remapped, #2269). Unlike `tandem_open`, keeps no backup of the edits: ADR-057 covers Claude's tools only. |
| `readOnly` | boolean | no | Force read-only mode. Used by the View Changelog button. |

**Response (200):**
```json
{ "data": { "documentId": "report-a1b2c3", "fileName": "report.md", "format": "md", "readOnly": false, "source": "file", ... } }
```

**Errors:** `400 BAD_REQUEST` (missing/non-string `filePath`, and unsupported format -- `UNSUPPORTED_FORMAT` is mapped to `BAD_REQUEST` by `errorCodeToLabel`), `404 NOT_FOUND` (the wire label; `FILE_NOT_FOUND`/`ENOENT` map to it), `400 INVALID_PATH`, `400 FORMAT_ERROR` (a `.pmd` file that is not valid Portable Markdown), `413 FILE_TOO_LARGE`, `423 FILE_LOCKED` (`EBUSY`, or `EPERM` from a syscall other than `open`), `403 PERMISSION_DENIED` (`EACCES`, or `EPERM` from `open`)

### POST /api/scratchpad

Create and open a Scratchpad tab. Equivalent to `tandem_scratchpad` but callable from the editor UI (used by the `Ctrl+N` shortcut and the `+` button's **New scratchpad** option).

**Request:** Body optional. When present it must be exactly `{ "content"?: string }` -- any other key is rejected.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `content` | string | no | Initial Scratchpad content. Capped at 1 MiB. |

**Response (200):**
```json
{ "data": { "documentId": "abc123", "fileName": "Scratchpad.md", "format": "md", "readOnly": false, "source": "upload", ... } }
```

**Errors:** `400 BAD_REQUEST` (unknown key, or non-string `content`), `413 PAYLOAD_TOO_LARGE` (content over 1 MiB)

### POST /api/close

Close an open document by its document ID. Equivalent to `tandem_close` but callable from the editor UI. Used by the client's tab close button.

**Request:**
```json
{ "documentId": "report-a1b2c3" }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `documentId` | string | yes | Document ID to close |

**Response (200):**
```json
{ "data": { "closedPath": "C:\\Users\\you\\docs\\report.md", "activeDocumentId": "invoice-d4e5f6" } }
```

`closedPath` is scrubbed to a basename for non-loopback callers (#1294).

**Errors:** `400 BAD_REQUEST` (missing documentId), `404 NOT_FOUND` (document not found)

---

### POST /api/upload

Open a file from uploaded content (no disk path). Used by the editor's drag-and-drop and file picker UI.

**Request:**
```json
{ "fileName": "notes.md", "content": "# My Notes\n\nSome content..." }
```

For binary formats (.docx), `content` is base64-encoded.

**Response (200):**
```json
{ "data": { "documentId": "notes-x1y2z3", "fileName": "notes.md", "format": "md", "readOnly": true, "source": "upload", "filePath": "upload://uuid/notes.md", ... } }
```

Uploaded files are always read-only — there is no disk path to save to. The synthetic `upload://` path is used as the session key. `tandem_save` on an uploaded file returns a session-only save. The user can open an editable copy of an uploaded `.md` file with **Edit a copy** in the status bar.

**Errors:** `400 BAD_REQUEST` -- covers both a malformed body and an unsupported format (`UNSUPPORTED_FORMAT` is mapped to `BAD_REQUEST` by `errorCodeToLabel`); `400 FORMAT_ERROR` (a `.pmd` file that is not valid Portable Markdown)

### CORS

Every `/api/*` route registered today passes the CORS + Host middleware explicitly as its `mw` argument. It is threaded **per route**, not mounted path-wide — only `enforceLoopbackMutation` is `app.use("/api", …)` — so a registration that omits `mw` loses both the CORS allowlist and the Host-header DNS-rebinding check (`isHostAllowed`). True by convention, not by construction.

The allowlist is three origins: `http(s)://127.0.0.1` and `http(s)://tauri.localhost` with any port, plus the Linux Tauri scheme `tauri://localhost` matched as an **exact string, never a `tauri://*` wildcard**. Bare `localhost` was narrowed out in PR #637. Absence of `Access-Control-Allow-Origin` is the denial — never `null` (#1291). Full posture: [security.md](security.md#cors-allowlist). The body size limit is 70 MB for `/api/upload`: whole files arrive as JSON, base64 for binary formats, and text as a JSON string whose escaping expands it. 70 MB covers a 16 MB file at up to ~4.3x, which takes base64 and the 2x of newlines and quotes; a text file made mostly of control characters escapes up to 6x, and over ~11.6 MB it is refused with `413 PAYLOAD_TOO_LARGE` rather than `FILE_TOO_LARGE`; the other routes' limits are in `ROUTE_OWNED_BODY_PARSERS` (`src/server/mcp/api-body-preparse.ts`), and a route not listed there gets 100 kB (#1981).

---

## Channel API (Real-Time Push)

The channel API endpoints expose real-time events from the editor as an SSE stream. The Tandem **channel shim** (a Claude-specific stdio MCP transport per [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration) §extras) consumes these endpoints and forwards events as `notifications/claude/channel` to Claude Code. **Other MCP clients subscribe to `/api/events` directly** — same stream, no shim. These are NOT MCP tools — they are HTTP endpoints on port 3479.

### GET /api/events

SSE (Server-Sent Events) stream of `TandemEvent` objects. The channel shim connects here and forwards events to Claude Code as `notifications/claude/channel`; the [plugin monitor](glossary.md#plugin-monitor) is a second consumer of this same stream, writing a payload-free wake line — the event's `type` and nothing else — to stdout as a plugin notification (#1354). It reads the full stream rather than `?filter=wake` only because its awareness flush needs `event.documentId`; the payload never leaves the monitor process.

**Headers:**
- `Accept: text/event-stream`
- `Last-Event-ID` (optional) — for reconnection replay

**Stream format:**
```
: connected

id: evt_1710936000000_a1b2c3
data: {"id":"evt_1710936000000_a1b2c3","type":"chat:message","timestamp":1710936000000,"documentId":"report-a1b2c3","payload":{"messageId":"msg_...","text":"Hello"}}

: keepalive
```

**With multi-session ownership on** (#2358 PR 4a, ADR-054; on since the flip, and a build with it off does neither): a stream whose `X-Claude-Session-Id` maps to an owner record gets only the events of documents that record holds or nobody holds, chat that record owns or may claim, and document-less events; a stream with no header, or one that maps to no record, gets the whole stream as above. Every stream also gets a payload-free nudge when work changes hands between sessions — `event: ownership-changed` followed by `data: {}`, with **no `id:` line**, so it never moves `Last-Event-ID`. It is not a `TandemEvent`: a direct subscriber should treat it as "call `tandem_checkInbox`", not parse `{}` as an event.

**While Tandem is unlicensed** (#1521) this answers `403` with `{ error: "LICENSE_REQUIRED", kind, message }` before any frame — a `Last-Event-ID` replays nothing — and a live stream is ended by the next event pushed while refused. The shared consumer (shim and monitor) treats that 403 as a licence refusal, not an outage: it retries every 5 minutes, reports no `channel-error`, and the plugin monitor prints the refusal once on stdout. Events pushed while refused are still buffered, and replay to the first consumer admitted after activation.

Events are only emitted for editor-originated Y.Map changes (MCP-originated writes are filtered via origin tagging). Keepalives are sent every 15 seconds. The event buffer holds up to 200 events or 60 seconds of history for reconnection replay.

**Channel shim bounds:** The shim gives the SSE handshake a 10-second deadline, then clears that handshake timer once response headers arrive. The long-lived response body is governed separately by a 60-second inactivity watchdog. Incoming SSE data is capped at 1 MB without a frame boundary; exceeding the cap is treated as a connection failure and retried.

### POST /api/channel-awareness

Push-consumer heartbeat: a channel shim or plugin monitor reports that it received an SSE event. Recorded server-side for diagnostics (`/health`'s loopback-only `push` field, and `tandem doctor`) and **never rendered as Claude's presence**.

Not literally one post per event: the consumer debounces (a burst collapses to one), and it is skipped entirely for annotation traffic that Solo mode suppresses, because that filter sits above the heartbeat. So a healthy attached consumer in Solo reports no events until a chat message arrives.

It used to write `ClaudeAwareness` into the document's awareness map, which drove the status pill. That was wrong: the caller posts on event *receipt*, not on Claude doing anything, so a channel shim whose host never negotiated the channel kept stamping `processing: …` and then `idle` for a process no model was attached to — the editor read "AI connected · idle" while nothing the user did reached Claude. Claude's real presence comes from `tandem_status` and the per-tool-call typing-presence marker, both written by Claude's own dispatches.

The heartbeat proves the server→consumer leg works. It does **not** prove delivery to a model, and nothing may gate on it.

Unknown keys in the body are ignored. Worth stating because this line previously claimed `focusParagraph` / `focusOffset` were kept for compatibility with pinned shim versions — no shim has ever sent them (a full-history `git log --all -S` across `src/channel/`, `src/monitor/` and `sse-consumer.ts` returns nothing). They described Claude's cursor, which this caller has never had first-hand knowledge of. The server also retains no `documentId` from this route: a document id is a filename slug, not an opaque hash, and nothing read it.

**Request:**
```json
{ "status": "processing: chat:message", "documentId": "report-a1b2c3", "active": true }
```

**Response:** `{ "ok": true }`

### POST /api/channel-reply

Channel shim forwards Claude's chat reply to the Y.Map('chat') on `__tandem_ctrl__`.

**Request:**
```json
{ "text": "I'll review that section.", "documentId": "report-a1b2c3", "replyTo": "msg_..." }
```

**Response:** `{ "sent": true, "messageId": "msg_1710936000000_x1y2z3" }`

**With multi-session ownership on (#2358 PR 4b; on since the flip):** the reply is judged by `tandem_reply`'s ownership rule, as the record the shim's `X-Claude-Session-Id` names, before anything is written. A refusal writes nothing and answers `409 { "error": "NOT_DOC_OWNER", "message", "details": { "reason", "holder", "documentId"?, … } }` (a refused post's `details` carries the same extra fields as `tandem_reply`'s), `400 INVALID_ARGUMENT` for a `documentId` that is not the message's, or `500 INTERNAL_ERROR` when the check itself fails. A shim whose session id no live record carries, and Tandem's Claude's own session id, are refused with `reason: "unlinked"` (or `"chat"`, naming Tandem's Claude, for a message Tandem's Claude answers); the message tells the model to use the `tandem` server's `tandem_reply` instead. An accepted reply is stamped with its message's document rather than the body's `documentId`; an accepted post (no `replyTo`, or one naming no user message) with what `tandem_reply`'s post rule decides, which for a post with no `documentId` is the active document when the shim's record holds it, otherwise none. Flag off, the route is unchanged.

The channel shim applies a 5-second request deadline. If the upstream hangs after response headers but before the JSON body completes, the shim returns a structured tool error to Claude instead of treating the response as successful non-JSON output.

### DELETE /api/chat

Clear all chat messages from the CTRL_ROOM Y.Map. The change syncs to connected editors in real time.

**Request body:** none

**Response:** `{ "ok": true, "cleared": 5 }`

### POST /api/channel-error

Channel shim reports connection errors.

**Request:**
```json
{ "error": "CHANNEL_CONNECT_FAILED", "message": "Lost connection after 5 retries" }
```

**Response:** `{ "ok": true }`

The shim gives this best-effort report a 3-second deadline.

### Channel permission relay (withdrawn, #1885)

`POST /api/channel-permission`, `GET /api/channel-permission` and `POST /api/channel-permission-verdict` were removed. They accepted and stored Claude Code's tool-approval prompts, but nothing could answer one: no verdict ever reached Claude Code. The stored prompts were readable by any local caller (#1884). The channel shim no longer declares the `claude/channel/permission` capability, so it no longer asks Claude Code to forward approval prompts; approve or deny them in Claude Code. An older shim that still declares the capability gets a 404 for each prompt it tries to forward, and the server stores nothing. See ADR-047's 2026-10-28 update.

### GET /api/notify-stream

SSE (Server-Sent Events) stream of toast notifications for the editor. Separate from `GET /api/events` (which pushes Y.Map events to the channel shim and the plugin monitor). Used for ephemeral notifications like annotation range failures and save errors.

**Headers:**
- `Accept: text/event-stream`

**Stream format:**
```
data: {"type":"error","title":"Range Error","message":"Annotation target text has moved","timestamp":1710936000000}

data: {"type":"warning","title":"Save Warning","message":"File is read-only","timestamp":1710936001000}
```

**Notification types:** `error` (auto-dismiss 8s), `warning` (auto-dismiss 6s), `info` (auto-dismiss 4s). The ring buffer holds up to 50 notifications. Duplicate notifications within a short window are deduplicated with a count badge in the editor.

---

## Claude Code CLI Runtime Contract

Claude is Tandem's default integration ([ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration)), so the Claude Code CLI runtime is part of Tandem's effective MCP wire contract. This section records the contract surfaces and how Tandem behaves against recent CLI changes (issue #1043, reviewing CLI releases 2.1.141–2.1.165).

### Streaming tool execution

As of CLI **2.1.154**, "Streaming tool execution is now always enabled, including when telemetry is disabled or on Bedrock/Vertex/Foundry." This was previously opt-in.

Tandem's MCP tools each return a **single discrete result** — there is no partial-result emission, no progress streaming, and no inter-call ordering dependency between tools. Streaming tool execution governs how the CLI *invokes and renders* tool calls (it can dispatch a tool before fully rendering the prior turn); it does **not** change the request/response shape an MCP server sees. So enabling it everywhere does not alter Tandem's contract.

**What "always enabled" can change in practice:** the CLI may issue tool calls more eagerly and with more concurrency. The HTTP MCP server (`McpServer`) and the stdio proxy (`src/cli/mcp-stdio.ts`) already tolerate concurrent in-flight requests — the proxy tracks each request id independently in `pendingRequests` and matches responses by id, so out-of-order completion is already handled.

**Smoke test (manual — not part of the automated suite).** Run against a current Claude Code CLI with the Tandem server up (`npm run dev:standalone`), connect via `/mcp`, then exercise the long-running / mutating tools and confirm each returns exactly one well-formed result with no partial output, truncation, or ordering surprise:

1. `tandem_edit` on a multi-paragraph document (verify the edit lands once, ranges resolve).
2. `tandem_save` (verify a single save result, file written once).
3. `tandem_open` with `force: true` (force-reload; verify content/annotations clear-and-repopulate in one result, and that the durable envelope's records come back).
4. Issue two tool calls back-to-back (e.g. `tandem_getOutline` then `tandem_edit`) and confirm responses are correctly correlated to their requests.

Expected result: no behavioral change versus the pre-2.1.154 opt-in path. Record the observed CLI version and outcome on issue #1043 when run.

### Session correlation env vars (`CLAUDE_CODE_SESSION_ID` / `CLAUDECODE`)

CLI **2.1.157** began injecting `CLAUDE_CODE_SESSION_ID` and `CLAUDECODE=1` into the environment of stdio MCP server subprocesses the CLI spawns; **2.1.163** extended this to `--resume`. The session id mirrors the `session_id` passed to hooks/Bash (a UUID).

**Decision: consume it as an opaque correlation tag, forwarded as an HTTP header.** Both stdio entry points Tandem ships are exactly such subprocesses — the channel shim (`src/channel/`) and the stdio proxy (`src/cli/mcp-stdio.ts`). `resolveClaudeSessionId()` in `src/shared/cli-runtime.ts` reads the id, but **only when `CLAUDECODE === "1"`** (so a value a user happened to export in their own shell is never forwarded), trims it, and applies a printable-ASCII length-bounded guard (header-injection / oversize defense). The id is then attached as the `X-Claude-Session-Id` header on outbound requests to the Tandem server:

- `authFetch` (channel/monitor SSE path: awareness, mode, error-report POSTs) attaches it unconditionally.
- The channel shim's `tandem_reply` POST attaches it via `withClaudeSessionHeader` (the permission-relay POST that also did was deleted in #1885).
- The stdio proxy attaches it to every forwarded JSON-RPC POST via the transport's `requestInit.headers`.

This is deliberately a **read-only metadata header**, not a route schema change: server routes that don't read it ignore it, so no server-side change was required to start emitting the correlation data onto the wire. The header gives the server (and host logs) the raw material to disambiguate concurrent Claude sessions in the channel queue. Wiring the server to *act* on the header (e.g. tagging channel-queue entries or scoping inbox traffic per session) is deferred until a concrete multi-session disambiguation need lands — the value is captured at the boundary now so that follow-up doesn't require touching every call site again.

### `claude mcp` secret redaction

CLI **2.1.141** fixed `claude mcp` list/get/add printing secrets to the terminal: `${VAR}` references are no longer expanded, and credential headers and URL secrets are redacted. Tandem writes a bearer token into the `.mcp.json` MCP-server entry headers (`src/server/integrations/apply.ts`), so on CLI ≥ 2.1.141 `claude mcp get tandem` no longer echoes that token to the terminal. See [troubleshooting.md](troubleshooting.md) for the operator-facing note.

## Related

- [Connecting an AI map](maps/connecting-ai.md): setup routes and real-time updates, with this reference in context.
- [Integrations](integrations.md): which clients work, and the one-screen summary of the tools.
- [Architecture](architecture.md): how tool calls, channel push and the plugin monitor move through the server.
- [Workflows](workflows.md): real sessions with the tool calls in them.
- [ADR-038](decisions.md#adr-038-mcp-first-integration-policy-claude-as-default-integration): the MCP-first integration policy.
- [ADR-045](decisions.md#adr-045-mcp-transport-multiplexing--one-mcpserver-per-session-keyed-by-mcp-session-id): one MCP server per client session.
- [Security](security.md): the loopback and origin gates in front of the HTTP API.
- [Glossary → Flat offsets](glossary.md#flat-offsets): the coordinate system every position argument uses.
