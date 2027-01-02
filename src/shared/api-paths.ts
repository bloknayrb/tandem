/**
 * Single source of truth for Tandem's internal HTTP path strings.
 *
 * Server route registration (`src/server/mcp/{api,channel}-routes.ts`) and every
 * client/CLI/channel-shim caller import from here so a rename hits one file.
 */

// --- Channel / event stream (SSE + push-back) -------------------------------
export const API_EVENTS = "/api/events";
/**
 * WebSocket only — a protocol upgrade, not an Express route. Registered on the
 * http.Server's `upgrade` event (`events/wake-socket.ts`), so it is NOT behind
 * `apiMiddleware` and carries its own guard. See that module's docblock: CORS
 * does not apply to a WS handshake, so the Origin check has to be a rejection.
 */
export const API_WAKE = "/api/wake";
export const API_NOTIFY_STREAM = "/api/notify-stream";
export const API_CHANNEL_AWARENESS = "/api/channel-awareness";
export const API_CHANNEL_ERROR = "/api/channel-error";
export const API_CHANNEL_REPLY = "/api/channel-reply";

// --- Mode / metadata --------------------------------------------------------
export const API_MODE = "/api/mode";
/** WS-A2: Solo→Tandem release. Flips mode server-side, clears held markers,
 * sends one release wake. Mutating → origin-allowlist + loopback gated. */
export const API_MODE_RELEASE = "/api/mode/release";
export const API_INFO = "/api/info";
// Multi-session document ownership (#2358 PR 5a, ADR-054; ownership design
// §10.1). Registered only while ownership is on; flag off both answer as an
// unknown route does. POST: Release or Assign a document (origin allowlist +
// loopback, in the handler). GET: the owners list, loopback-only in the handler.
export const API_OWNERSHIP = "/api/ownership";
export const API_OWNERSHIP_OWNERS = "/api/ownership/owners";
// Embedded `tandem doctor` report for the client's "Copy diagnostics" button.
// Loopback-only (the report embeds absolute paths / PIDs).
export const API_DIAGNOSTICS = "/api/diagnostics";
// Diagnostic health endpoint. Loopback callers additionally receive
// `hasSession: boolean` — whether an MCP client transport is currently open
// (an agent is connected, regardless of whether the auto-launcher spawned it).
export const API_HEALTH = "/health";

// --- Document lifecycle -----------------------------------------------------
export const API_OPEN = "/api/open";
export const API_CLOSE = "/api/close";
export const API_SAVE = "/api/save";
export const API_RENAME = "/api/rename";
export const API_UPLOAD = "/api/upload";
export const API_SCRATCHPAD = "/api/scratchpad";
export const API_CONVERT = "/api/convert";
// Raw-markdown source view/edit (#1021). GET returns the document's literal
// markdown; POST replaces the Y.Doc content from a user-supplied markdown string.
export const API_DOCUMENT_RAW = "/api/document/raw";
export const API_DOCUMENT_COMPARE = "/api/document/compare";
// What the editor draws from an open .pmd's non-body sections (style breaks, form values).
export const API_PMD_VIEW = "/api/pmd/view";
// One checked image asset of an open .pmd, for the editor to draw.
export const API_PMD_ASSET = "/api/pmd/asset";
// An open .pmd laid out into real pages (LAYOUT.md), and one of those pages as SVG.
export const API_PMD_PAGES = "/api/pmd/pages";
export const API_PMD_PDF = "/api/pmd/pdf";
export const API_PMD_PAGE = "/api/pmd/page";
/** A `.pmd` layout's faces, rebuilt for the window (`routes/pmd-fonts.ts`). */
export const API_PMD_FONTS = "/api/pmd/fonts";
/** A live layout's word positions, matched to the editor's blocks (ADR-063 rule 3; dark). */
export const API_PMD_RUNS = "/api/pmd/runs";
/** A live layout's page drawn without the words the window draws itself (dark). */
export const API_PMD_RUNS_PAGE = "/api/pmd/runs/page";
/** An open `.pmd`'s text as source, and an edited one put back (`routes/pmd-source.ts`). */
export const API_PMD_SOURCE = "/api/pmd/source";
export const API_PMD_SOURCE_CHECK = "/api/pmd/source/check";
/** Whether comments go into a `.pmd` (`routes/pmd-comments.ts`). */
export const API_PMD_COMMENTS = "/api/pmd/comments";
/** Make a `.pmd` from a Markdown document, then write it beside that, or hand it over (`routes/pmd-copy.ts`). */
export const API_PMD_COPY = "/api/pmd/copy";
export const API_PMD_COPY_SAVE = "/api/pmd/copy/save";
export const API_PMD_COPY_TEXT = "/api/pmd/copy/text";
export const API_PMD_COPY_OPEN = "/api/pmd/copy/open";
/** The notes a `[[link]]` could mean (`routes/find-note.ts`). Tandem's own window only. */
export const API_DOCUMENT_FIND_NOTE = "/api/document/find-note";
/** The pictures a Markdown document names (`routes/note-pictures.ts`). Tandem's own window only. */
export const API_DOCUMENT_PICTURES = "/api/document/pictures";
export const API_DOCUMENT_PICTURE = "/api/document/picture";
export const API_DOCUMENT_RELOAD = "/api/document/reload";
// What a window still held when the server restarted (#2837): its Y.Doc state, as bytes.
export const API_WINDOW_COPY = "/api/document/window-copy";
// Pre-overwrite document backups (#1086). GET lists a document's restorable
// snapshots; POST restores one through the reload lifecycle.
export const API_BACKUPS = "/api/backups";
export const API_BACKUPS_RESTORE = "/api/backups/restore";
export const API_BACKUPS_ACKNOWLEDGE = "/api/backups/acknowledge";
// Settings > Replay tutorial (#2605): restore welcome.md's original text, open
// it, and reset the tutorial seeds. Takes no body.
export const API_REPLAY_TUTORIAL = "/api/replay-tutorial";
// Resolve an external-conflict prompt (#1069, all formats since #1238): keep
// the in-memory unsaved edits (re-baseline) or reload fresh from the on-disk file.
export const API_EXTERNAL_CONFLICT_RESOLVE = "/api/external-conflict/resolve";
// Answer the read-only-file prompt (#2273): overwrite the read-only file
// anyway (POSIX only), or stop asking on autosave for this open document.
export const API_READ_ONLY_FILE_RESOLVE = "/api/read-only-file/resolve";
// The status bar's "Make editable" / "Edit a copy" (#1590). Tandem's own window only.
export const API_DOCUMENT_MAKE_EDITABLE = "/api/document/make-editable";

// --- Annotations ------------------------------------------------------------
export const API_ANNOTATION_REPLY = "/api/annotation-reply";
export const API_REMOVE_ANNOTATION = "/api/remove-annotation";
// Self-healing stale store.lock reclaim (#1077) — wired to the
// store-readonly banner's Reclaim button.
export const API_STORE_RECLAIM_LOCK = "/api/store/reclaim-lock";

// --- Chat -------------------------------------------------------------------
export const API_CHAT = "/api/chat";

// --- Sessions (persisted-session management UI, #103) -----------------------
export const API_SESSIONS = "/api/sessions";
export const API_SESSIONS_DELETE = "/api/sessions/delete";
export const API_SESSIONS_CLEAR = "/api/sessions/clear";

// --- Process lifecycle (#1088) ----------------------------------------------
// Graceful shutdown trigger. The Tauri shell POSTs here before falling back to
// a hard kill so the Node shutdown sequence (dirty-doc flush + session save)
// runs on restart/update. Loopback-only; HTTP mode only.
export const API_SHUTDOWN = "/api/shutdown";

// --- Licensing (#1116, ADR-040) ---------------------------------------------
// GET status is full only to Tandem's own window or an Origin-less loopback
// caller (the full state carries the licensee email + opaque licenseId), and
// scrubbed for everyone else. POST activate and deactivate gate on the origin
// allowlist, loopback and the own-window test inside the handler.
export const API_LICENSE_STATUS = "/api/license/status";
export const API_LICENSE_ACTIVATE = "/api/license/activate";
/** Remove this device's licence (#1943): local only, no seat release. */
export const API_LICENSE_DEACTIVATE = "/api/license/deactivate";

// --- Auth -------------------------------------------------------------------
// NOTE: the legacy `/api/setup` route was removed in #477 PR 3c-ii-c; setup is
// now wizard-driven (`POST /api/integrations/apply`) or scriptable via
// `tandem setup --apply`.
export const API_ROTATE_TOKEN = "/api/rotate-token";

// --- Auto-launcher (Claude Code supervisor, #477 PR 4b) ---------------------
export const API_LAUNCHER_STATUS = "/api/launcher/status";
export const API_LAUNCHER_NONCE = "/api/launcher/nonce";
export const API_LAUNCHER_RELAUNCH = "/api/launcher/relaunch";
export const API_LAUNCHER_START_FRESH = "/api/launcher/start-fresh";
/** Promote a `deferred-autostart` launcher to a live supervisor (#1236), or,
 * with `userInitiated: true` in the body, start an existing supervisor's
 * Claude from standby — the Start control (#2195). Distinct from
 * `start-fresh`, which drops the conversation. */
export const API_LAUNCHER_START = "/api/launcher/start";
/** How Tandem's Claude starts and how long it runs (#2195). GET reads, POST
 * merges a partial patch. Lives in `launcher-settings.json`, not
 * `integrations.json`. */
export const API_LAUNCHER_SETTINGS = "/api/launcher/settings";
export const API_LAUNCHER_WORKING_DIRECTORY = "/api/launcher/working-directory";
/** Read-only "would relaunching here move Claude?" preview (#1282). POST
 * because it carries a path in the body, not because it mutates — it does not,
 * which is also why it takes no nonce. Loopback-only: the answer reconstructs
 * the launcher `cwd` that `GET /api/launcher/status` withholds off-loopback. */
export const API_LAUNCHER_CWD_PREVIEW = "/api/launcher/cwd-preview";
