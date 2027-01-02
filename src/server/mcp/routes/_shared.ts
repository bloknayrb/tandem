import type { NextFunction, Request, Response } from "express";
import { crossBasename } from "../../../shared/cross-basename.js";
import { DOCUMENT_CHANGED, type MarkdownSource } from "../../../shared/markdown-source.js";
import { isLoopback } from "../../auth/middleware.js";

/** Express middleware/handler function type (Express 5 compatible). */
export type Handler = (req: Request, res: Response, next: NextFunction) => void;

/**
 * Strip an absolute path to a basename for non-loopback callers (#1294).
 *
 * The project already had this convention — `GET /api/backups` and
 * `GET /api/sessions` each implemented it by hand — and several surfaces missed
 * it, which is what made it one missing convention rather than N bugs. It lives
 * here so the next route inherits it instead of re-deciding it.
 *
 * `GET /api/info` is a deliberate exception, NOT an example: it returns
 * `changelogPath` / `workflowsPath` / `welcomePath` / `licensePath` absolute to every
 * authenticated caller, because the remote browser client feeds them straight
 * back to `/api/open` and a basename would not resolve. See the note in
 * `routes/info.ts`. Do not read this helper's existence as a claim that every
 * path-bearing route is scrubbed.
 *
 * An absolute path discloses the username and the home-directory / install
 * layout: reconnaissance for a targeted path attack. Loopback callers get the
 * real path, because the local UI genuinely needs it.
 *
 * Accepted residual, recorded so it stays a decision: a basename can itself
 * carry a username or be sensitive (`Q3-layoffs.md`). Basename is nonetheless
 * what the existing read-side routes return, and matching them exactly is the
 * point — a mutating twin that scrubs *harder* than its read twin reopens the
 * drift this consolidation exists to close.
 *
 * Uses `crossBasename`, not `path.basename`: on Linux the latter does not treat
 * `\` as a separator, so a Windows-style path would pass through whole.
 */
export function scrubPathForCaller(req: PeerRequest, absPath: string): string {
  return isLoopbackRequest(req) ? absPath : crossBasename(absPath);
}

/**
 * Reduce a URL to scheme + authority for non-loopback callers.
 *
 * The sibling of {@link scrubPathForCaller}, and per-caller for the same reason:
 * loopback gets the real value because the local UI genuinely needs it. A twin
 * that scrubbed harder than its sibling would reopen the drift the note above
 * exists to close.
 *
 * Reduced rather than dropped. The authority is the one part a caller can act
 * on — it is what distinguishes "this entry points off-box" from "this entry
 * points at loopback" — while userinfo, path, query and fragment are the parts
 * that carry credentials, tokens and layout.
 *
 * Built BY CONSTRUCTION from `protocol` + `host`: nothing is copied and then
 * stripped, so there is no strip step to get wrong, and a URL component nobody
 * anticipated cannot ride out. `host` carries the port and excludes userinfo.
 *
 * Returns `undefined` — meaning "drop the field" — for a string `new URL()`
 * refuses, and for a parsed URL with no authority at all (`file:///home/alice/x`,
 * `foo:bar`), whose `host` is `""`. Guessing at either would re-emit the path
 * this helper exists to withhold.
 */
export function scrubUrlForCaller(req: PeerRequest, url: string): string | undefined {
  if (isLoopbackRequest(req)) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.host === "") return undefined;
  return `${parsed.protocol}//${parsed.host}`;
}

/** Nullable twin of {@link scrubPathForCaller}, for optional path fields. */
export function scrubOptionalPathForCaller(
  req: PeerRequest,
  absPath: string | null | undefined,
): string | null {
  if (absPath === null || absPath === undefined) return null;
  return scrubPathForCaller(req, absPath);
}

/**
 * Loopback test for a request. Reads `req.socket.remoteAddress` only — never the
 * `Host` header, which is forgeable and is what makes DNS rebinding a non-issue.
 */
export function isLoopbackRequest(req: PeerRequest): boolean {
  return isLoopback(req.socket?.remoteAddress);
}

/**
 * The only part of a request these helpers need. Deliberately structural rather
 * than `express.Request`: `res.req` is typed `IncomingMessage`, and the peer
 * address is the sole input to the loopback decision anyway — widening to the
 * full Express type would force a cast at the one call site that matters most.
 */
export interface PeerRequest {
  socket?: { remoteAddress?: string | undefined };
}

/**
 * Shape check for a caller-supplied documentId, before it reaches the registry.
 *
 * Bounded length + room-name character class. Extracted here (#1295 L2) so the
 * destructive backup-restore route validates identically to `document/reload`
 * rather than re-deriving it — a second copy is how the scrub convention in
 * this file drifted in the first place.
 *
 * This is a SHAPE check only. Callers must still confirm the document is open
 * (`hasDoc`) before acting: a well-formed id for a closed document is not a
 * valid target.
 */
const MAX_DOCUMENT_ID_LENGTH = 256;
const DOCUMENT_ID_RE = /^[A-Za-z0-9._-]+$/;
export function isValidDocumentId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= MAX_DOCUMENT_ID_LENGTH &&
    DOCUMENT_ID_RE.test(id)
  );
}

/**
 * Every error code an `/api` route can answer with: its HTTP status, and its
 * JSON-body label. A code missing here answers `500 INTERNAL` and logs a stack,
 * which reports a refusal as a Tandem crash, so
 * `tests/server/routes/error-code-table.test.ts` fails on a code the server
 * tags an error with that has no row (#2772).
 *
 * A row with no `label` never reaches {@link sendApiError}: `renameDocument`'s
 * codes go out through `routes/rename.ts` (which sends the raw code) and the
 * `tandem_rename` MCP tool.
 */
const API_ERRORS: Readonly<Record<string, { status: number; label?: string }>> = {
  ENOENT: { status: 404, label: "NOT_FOUND" },
  FILE_NOT_FOUND: { status: 404, label: "NOT_FOUND" },
  NOT_FOUND: { status: 404, label: "NOT_FOUND" },
  // Its own label, not NOT_FOUND (#1796). Both are 404, but they are different
  // conditions with different recoveries — "open a document first" versus
  // "that path is not on disk" — and folded together `POST /api/convert` with
  // no document open and with a missing file returned byte-identical bodies to
  // a non-loopback caller. Also reached by `reload-family.ts`.
  NO_DOCUMENT: { status: 404, label: "NO_DOCUMENT" },

  INVALID_PATH: { status: 400, label: "INVALID_PATH" },
  UNSUPPORTED_FORMAT: { status: 400, label: "BAD_REQUEST" },
  INVALID_ARGUMENT: { status: 400, label: "BAD_REQUEST" },
  // A `.pmd` file Tandem cannot read as Portable Markdown (#2772): the file is
  // at fault, not the server, and the message says what is wrong with it.
  FORMAT_ERROR: { status: 400, label: "FORMAT_ERROR" },
  INVALID_NAME: { status: 400 },
  EXTENSION_MISMATCH: { status: 400 },
  PATH_REJECTED: { status: 400 },

  READ_ONLY: { status: 403, label: "READ_ONLY" },
  // Convert's permission classification (#1796): EACCES/EPERM from the
  // probe for a free name or the write — a distinct producer from the raw
  // `EACCES` errno below, but the same actionable meaning.
  PERMISSION_DENIED: { status: 403, label: "PERMISSION_DENIED" },
  EACCES: { status: 403, label: "PERMISSION_DENIED" },

  ANNOTATION_RESOLVED: { status: 409, label: "ANNOTATION_RESOLVED" },
  NOT_RENAMABLE: { status: 409 },
  ALREADY_EXISTS: { status: 409 },
  RENAME_IN_PROGRESS: { status: 409 },
  COMMENTS_UNREAD: { status: 409 },
  RELOAD_IN_PROGRESS: { status: 409, label: "RELOAD_IN_PROGRESS" },
  EXTERNAL_CONFLICT: { status: 409, label: "EXTERNAL_CONFLICT" },
  // `POST /api/document/reload` answers it itself, with the text to merge.
  DOCUMENT_CHANGED: { status: 409, label: "DOCUMENT_CHANGED" },
  // `firstFree` (new-file-beside.ts) exhausted its numbered-suffix budget.
  // Its own label, not folded onto EXTERNAL_CONFLICT: the two are different
  // conditions ("the file changed under us" vs. "every candidate name was
  // already taken") and a caller can only act on CONFLICT by renaming, not
  // by reloading.
  CONFLICT: { status: 409, label: "CONFLICT" },

  FILE_TOO_LARGE: { status: 413, label: "FILE_TOO_LARGE" },
  // `/api/convert`'s empty-output guard (#1796) — a content condition on the
  // source document, not a server fault.
  EMPTY_CONVERSION: { status: 422, label: "EMPTY_CONVERSION" },

  EBUSY: { status: 423, label: "FILE_LOCKED" },
  // `EPERM` still reaches here from a syscall other than `open` (a lock or the
  // read-only attribute); `sendApiError` remaps the `open` case to
  // PERMISSION_DENIED before looking it up (#2008).
  EPERM: { status: 423, label: "FILE_LOCKED" },

  // `/api/convert`'s .md write succeeded and the file could not be
  // reopened as a tab — genuinely a server fault, but with its own label so the
  // RESPONSE BODY distinguishes "we wrote your file but couldn't open it" from
  // an undifferentiated internal failure: for a non-loopback caller that is the
  // whole difference between `GENERIC_ERROR_MESSAGE`'s "The file was written
  // but could not be reopened." and "The operation failed."
  //
  // It changes nothing in the LOG: `sendApiError` logs `err` for a 500 and
  // never the label.
  OPEN_FAILED: { status: 500, label: "OPEN_FAILED" },
  // The unsaved edits could not be kept first: a server fault. An editor route
  // answers this code itself, as a 409 (`sendEditorBackupFailed`).
  BACKUP_FAILED: { status: 500, label: "INTERNAL" },
  // The markdown parse worker's queue is full, or the server is stopping (#2610).
  PARSE_BUSY: { status: 503, label: "BUSY" },
};

/** Own rows only, so a code such as `"constructor"` finds nothing. */
function apiErrorRow(code: string | undefined) {
  return code !== undefined && Object.hasOwn(API_ERRORS, code) ? API_ERRORS[code] : undefined;
}

/** The codes {@link API_ERRORS} holds a row for. Exported for testing. */
export const API_ERROR_CODES: readonly string[] = Object.keys(API_ERRORS);

/** Map error code to HTTP status. Exported for testing. */
export function errorCodeToHttpStatus(code: string | undefined): number {
  return apiErrorRow(code)?.status ?? 500;
}

/** Map a Node/custom error code to a JSON-body error label. Exported for testing. */
export function errorCodeToLabel(code: string): string {
  return apiErrorRow(code)?.label ?? "INTERNAL";
}

/**
 * Map thrown API error codes to HTTP responses. Not scoped to any one
 * producer: the open pipeline, the reload family and the annotation layer all
 * feed it, which is why `API_ERRORS` carries `RELOAD_IN_PROGRESS`,
 * `EXTERNAL_CONFLICT` and `ANNOTATION_RESOLVED` alongside the open codes.
 *
 * #1294: a raw `fs` error message embeds the absolute path Node was operating
 * on, so echoing `e.message` put the app-data layout in the body of any failed
 * restore or lock-reclaim. Non-loopback callers now get the structured label
 * only; the detail stays on stderr, where it is still there for debugging.
 * This follows `sendInternal` in `integrations/api-routes.ts`, which already
 * made that trade.
 *
 * Gated via `res.req` rather than a new parameter: there are 18 call sites
 * across 12 files, and changing every signature to thread a `req` that Express
 * already hangs off the response is churn without a safety gain.
 */
export function sendApiError(res: Response, err: unknown): void {
  const e = err as NodeJS.ErrnoException;
  // #2008: on Windows libuv reports ERROR_ACCESS_DENIED as `EPERM`, not
  // `EACCES`, and only the failing syscall separates a permission refusal from
  // a lock — `EPERM` on `open` is always a refusal, `EPERM` on `rename` is a
  // lock or the read-only attribute. Same rule as `lockOrPermissionCode`
  // (src/server/mcp/response.ts); read its docblock for the measurements.
  // Written out here rather than imported: `response.ts` pulls in
  // `events/queue.js` → `yjs/provider.js` → `@hocuspocus/server`, and 22
  // modules import this file, so that edge would land Hocuspocus in every
  // `/api` route's module init. A leaf every route imports has to stay a leaf.
  const code = e.code === "EPERM" && e.syscall === "open" ? "PERMISSION_DENIED" : (e.code ?? "");
  const status = errorCodeToHttpStatus(code);
  const label = errorCodeToLabel(code);
  const detail =
    label === "FILE_LOCKED" ? "File is locked by another program." : (e.message ?? String(err));
  // 503 is a retryable refusal (PARSE_BUSY, #2610), not a fault: no stack.
  if (status >= 500 && status !== 503) console.error("[Tandem] Unhandled API error:", err);
  else if (status >= 400) console.warn(`[Tandem] API error (${status}): ${detail}`);
  // `res.req` is always set by Express for a live response; the fallback is
  // fail-closed (treat an unknown caller as remote) rather than fail-open.
  const loopback = res.req ? isLoopbackRequest(res.req) : false;
  const msg = loopback ? detail : (GENERIC_ERROR_MESSAGE[label] ?? "The operation failed.");
  res.status(status).json({ error: label, message: msg });
}

/**
 * Path-free replacements for {@link sendApiError}'s detail, keyed by LABEL —
 * i.e. by what `errorCodeToLabel` returns, not by the incoming error code.
 *
 * The distinction is load-bearing and was got wrong once: the original entry was
 * keyed `FILE_NOT_FOUND`, which `errorCodeToLabel` never emits (it folds ENOENT
 * / FILE_NOT_FOUND / NOT_FOUND into `NOT_FOUND`), so the most
 * common 404 fell through to the catch-all. Every label the mapper can return
 * needs an entry here or it silently degrades to "The operation failed.";
 * `path-scrub.test.ts` asserts that exhaustively.
 */
export const GENERIC_ERROR_MESSAGE: Record<string, string> = {
  NOT_FOUND: "The requested file was not found.",
  NO_DOCUMENT: "No document is open, or the one named is not open.",
  INVALID_PATH: "The path is not valid.",
  BAD_REQUEST: "The request was not valid.",
  FORMAT_ERROR: "The file is not valid for its format.",
  READ_ONLY: "The document is read-only.",
  RELOAD_IN_PROGRESS: "A reload is already in progress.",
  EXTERNAL_CONFLICT: "The file was modified outside Tandem.",
  DOCUMENT_CHANGED: "The document changed meanwhile.",
  ANNOTATION_RESOLVED: "The annotation is already resolved.",
  FILE_TOO_LARGE: "The file is too large.",
  FILE_LOCKED: "File is locked by another program.",
  PERMISSION_DENIED: "Permission denied.",
  CONFLICT: "Could not find an available filename.",
  EMPTY_CONVERSION: "Conversion produced no extractable text.",
  OPEN_FAILED: "The file was written but could not be reopened.",
  BUSY: "Tandem is busy. Try again in a moment.",
  INTERNAL: "The operation failed.",
};

/** Labels {@link errorCodeToLabel} can return. Exported for the exhaustiveness test. */
export const ERROR_LABELS: readonly string[] = [
  ...new Set([...Object.values(API_ERRORS).flatMap((row) => row.label ?? []), "INTERNAL"]),
];

/**
 * An editor route's answer when the unsaved edits its action would discard
 * could not be kept first (ADR-057): `409 BACKUP_FAILED` with the editor's own
 * `message`, so the client can offer its "… anyway". Answered per route, not
 * through `errorCodeToHttpStatus`, which maps BACKUP_FAILED to 500; the
 * thrown message is addressed to Claude and never reaches the editor. Returns
 * whether it answered.
 */
export function sendEditorBackupFailed(res: Response, err: unknown, message: string): boolean {
  const e = err as { code?: unknown; keptBackupNote?: unknown } | null;
  if (e?.code !== "BACKUP_FAILED") return false;
  // The fixed message replaces the error's own, so carry the kept-edits sentence over (#2605).
  const note = typeof e.keptBackupNote === "string" ? ` ${e.keptBackupNote}` : "";
  res.status(409).json({ error: "BACKUP_FAILED", message: message + note });
  return true;
}

/** The 409 of a source view's stale apply, with the source as the document reads now. */
export function sendDocumentChanged(res: Response, now: MarkdownSource): void {
  const message = "The document changed after this text was read. Nothing was applied.";
  res.status(409).json({ error: DOCUMENT_CHANGED, message, ...now });
}
