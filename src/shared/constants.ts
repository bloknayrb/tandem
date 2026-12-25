export const DEFAULT_WS_PORT = 3478;
/**
 * How long the stdio bridge (`src/cli/mcp-stdio.ts`) waits for the server to
 * answer one request before it answers the client itself, by default
 * (`TANDEM_REQUEST_TIMEOUT_MS` overrides it). Here, not in the bridge module,
 * so a test can read it without loading the bridge, which installs process
 * handlers when it loads. The server's operation-queue wait limit must stay
 * well under it (`tests/server/doc-op-queue.test.ts`).
 */
export const STDIO_BRIDGE_REQUEST_TIMEOUT_MS = 30_000;

export const DEFAULT_MCP_PORT = 3479;

/**
 * Trial length in days (ADR-040 §5: equal to clause (a) of the `LICENSE`
 * Additional Use Grant: 14 days of use, including the AI features, from the first
 * launch of v1.0 or later on a device, counted once across versions; after that
 * the AI features need a key). `tests/docs/trial-length-claims.test.ts` pins this
 * number to that clause.
 *
 * Lives in `shared` so the *client* copy ("N of 14 days left") is generated from
 * the same number the server clock uses, rather than hand-written in each
 * surface — the trial length appears in banner and CLI text, and a silent
 * drift between the copy and the enforcement would be an accusation of bad
 * faith, not a typo. `src/server/license/paths.ts` re-exports it.
 */
export const TRIAL_DAYS = 14;

/**
 * Licence grace period in days (#2231, ADR-040 amendment 2026-10-28): how long
 * the AI features stay on after an installed licence first fails its check.
 * Deliberately a separate constant from `TRIAL_DAYS`: the two are equal today
 * by choice, not by definition, and changing one must not move the other.
 * Shared for the same reason as `TRIAL_DAYS` — the "N of 14 days" copy in the
 * client and the CLI is generated from the number the server clock uses.
 */
export const LICENSE_GRACE_DAYS = 14;

export const TANDEM_REPO_URL = "https://github.com/bloknayrb/tandem";
export const TANDEM_ISSUES_NEW_URL = `${TANDEM_REPO_URL}/issues/new`;

/**
 * The two commands that install Tandem's Claude Code plugin, in order.
 *
 * THE canonical rationale for showing rather than running them; other surfaces
 * point here rather than restating it.
 *
 * It is a choice, not a limitation — `POST /api/integrations/install-claude-code`
 * already shells out to install the Claude CLI, `apply.ts` already writes
 * `~/.claude.json` and the skill, and `cowork_installer.rs` already writes a
 * plugin registry. The capability plainly exists. Two things make this the one
 * we decline to automate: the personal-Claude-Code registry schema is
 * reverse-engineered rather than supported, so a write we get wrong breaks a
 * tool that is not ours; and enabling a plugin installs hooks that run in the
 * user's own sessions. Registering a marketplace adds a trusted source, and
 * that consent should be typed by the user, in the user's shell.
 *
 * Being display-only is what made them easy to leave in exactly one place:
 * `tandem setup` printed them and the desktop wizard did not, so on the primary
 * distribution channel a whole push route was undiscoverable (#1390). Shared so
 * the CLI and the wizard cannot say different things.
 *
 * The identities here are the manifest's: plugin `tandem` from marketplace
 * `tandem-editor`, sourced from `bloknayrb/tandem`. `tests/plugin-manifest.test.ts`
 * pins this array against `.claude-plugin/*.json` rather than trusting the match.
 */
export const CLAUDE_PLUGIN_INSTALL_COMMANDS = [
  "claude plugin marketplace add bloknayrb/tandem",
  "claude plugin install tandem@tandem-editor",
] as const;

/** Tandem's website. The public face — distinct from the source repo. */
export const TANDEM_SITE_URL = "https://tandem.ink";

/**
 * Where to buy a license. Referenced by every surface that can tell a user their
 * trial has ended — the trial banner, Settings' License tab
 * (`SettingsLicenseTab.svelte`), the AI refusal copy in `license-copy.ts` (the
 * MCP error and every `/api` 403 body), and `tandem license`. The in-app AI-off
 * notice is not one of them; it links to Settings → License. Never shown for an
 * installed licence that fails to verify. Telling someone to "activate a
 * license" without saying where to get one is the most avoidable dead end in the
 * whole flow.
 *
 * Opens the checkout itself (Bryan, 2026-12-23): `/buy` shows price and tax and
 * links the terms, refund policy and pricing details. Installed copies keep this
 * URL for good, so the site must never rename the route.
 */
export const TANDEM_PURCHASE_URL = `${TANDEM_SITE_URL}/buy`;

/**
 * Where a buyer with a licensing problem should write. Deliberately NOT the
 * public issue tracker: an activation failure funnels people toward pasting
 * their license blob for help, and that blob carries their own email address.
 *
 * Keep this in sync with the issuance Worker's `reply_to`
 * (`infra/license-issuance-worker/src/worker.ts`) — they are the same promise
 * made in two places.
 *
 * The mailbox is live (confirmed 2026-07-27). Keep it that way: it is printed
 * to buyers at their most frustrated moment, and `docs/security.md` also routes
 * *security reports* here — an address that bounces is worse than the GitHub
 * tracker it replaces.
 *
 * Three consumers now, not just licensing: the license surfaces, `docs/security.md`,
 * and `CoworkSettings.svelte`'s schema-drift **Report** link. The name says
 * SUPPORT, not LICENSING, and this is a general support address — but keep this
 * list complete, because "who writes to this mailbox" is what decides whether it
 * can ever be repointed at a licensing-only inbox.
 */
export const TANDEM_SUPPORT_EMAIL = "support@tandem.ink";

/**
 * The switch for the local-model collaborator and its UI (ADR-039, #1123): the
 * Settings → Models & chat, the first-run window, the chat-answerer control and the
 * server-side loop that lets a model on this computer or the local network
 * answer chat and, if the user allows it, comment and suggest changes. On since 0.32. Cloud providers
 * stay hidden in the UI (ADR-039 P4). Turning it back off is its own reviewed
 * release, not a one-line revert: a dark build after a lit one misreads what the
 * lit build left behind (chat sent during a local period is handed to Claude,
 * and the local model's stamped comments reach Claude as Claude's own), so
 * ADR-039's flip amendment (R-a) must be read first.
 */
export const BYO_MODELS_ENABLED = true;

/**
 * `.docx` support ships DARK (ADR-053, 2026-09-24): it isn't fit for serious
 * work, and its replacement engine (ADR-052) is shelved. The code and its
 * tests stay; a released build refuses `.docx` everywhere.
 *
 * This literal is what the client reads, and `tsup.config.ts` injects it into
 * the server and cli bundles as `__DOCX_ENABLED__` (read by
 * `src/server/file-io/docx-flag.ts`, where the define wins and the
 * `TANDEM_DOCX=1` env fallback exists only for tsx/vitest). It is coupled to
 * the Rust `DOCX_ENABLED` in `src-tauri/src/open_candidate.rs` and to the
 * `docx` entry in `tauri.conf.json`'s `fileAssociations`;
 * `tests/build/file-association-alignment.test.ts` fails on a half-flip.
 * ADR-053 carries the full re-enable checklist.
 */
export const DOCX_ENABLED = false;

/**
 * Tandem's Cowork setup ships DARK (ADR-055): the route it builds
 * (per-workspace plugin entries plus a firewall rule) is unverified under the
 * desktop sidecar's loopback pin. The code and its tests stay.
 *
 * Client-only on the TypeScript side: every site that mounts a Cowork
 * component or starts a status poller reads this literal, so a dark desktop
 * build sends no `cowork_*` invoke at all. It is coupled to the Rust
 * `COWORK_ENABLED` in `src-tauri/src/cowork_commands.rs`, which refuses the
 * enable-side commands and never spawns the heal task;
 * `tests/build/cowork-dark-gate.test.ts` fails on a half-flip. ADR-055 carries
 * the re-enable checklist.
 */
export const COWORK_ENABLED = false;

/**
 * Listening beyond this computer ships DARK (ADR-056): a non-loopback
 * `TANDEM_BIND_HOST` is refused at the top of `main()` in HTTP mode and
 * ignored in stdio mode, where nothing listens on it. Nothing in the product
 * ever set it, and the only thing it gave was remote reach into `/api` reads
 * and every MCP tool. The LAN code (Host allowlist, `NON_LOOPBACK_ALLOWED`,
 * the token-on-LAN checks) stays merged and tested, unreachable from another
 * machine while this is false.
 *
 * A literal with no build define and no environment override on purpose: an
 * override would be a second opt-in to the exposure this removes. The lit path
 * is tested by passing the flag to `resolveBindHostEnv` (`bind-check.ts`).
 * ADR-056 carries the re-enable checklist.
 */
export const LAN_BIND_ENABLED = false;

/**
 * Multi-session document ownership (#2358, ADR-054): on since the flip PR
 * (ADR-054's flip amendment). Each document and each chat message has one
 * owner session, and only it answers.
 *
 * This literal is the release truth. `tsup.config.ts` injects it into the
 * server and cli bundles as `__OWNERSHIP_ENABLED__` (read by
 * `src/server/ownership-flag.ts`, where the define wins), so no environment
 * variable changes ownership in a release. Without a define (tsx, vitest) the
 * flag follows this literal unless `TANDEM_OWNERSHIP` is set, which tests use
 * to run the dark path (`""`). The client reads no flag: everything it shows
 * rides on fields a dark server never writes.
 *
 * `tests/server/ownership-flag.test.ts` pins this literal; while it is `true`,
 * that file also fails while any row of `tests/server/ownership-flip-blockers.ts`
 * is open and not accepted. Setting it back to `false` is its own reviewed
 * release, not a revert: the shipped skill describes the lit server.
 */
export const OWNERSHIP_ENABLED = true;

export const DOCX_EXTENSION = ".docx";

/** What a flag-refused `.docx` tells the user, on every surface that refuses one. */
export const DOCX_UNSUPPORTED_MESSAGE =
  "Word (.docx) files aren't supported in this version of Tandem. " +
  "In Word, save a copy as Plain Text (.txt) to edit it here, or as Web Page (.html) to review it read-only.";

/**
 * File extensions the server accepts for opening, excluding `.docx`, which is
 * added only while `.docx` support is enabled: the server's full set is
 * `supportedExtensions()` in `src/server/file-io/docx-flag.ts`, the client's
 * is `CLIENT_EXTENSIONS` below.
 *
 * This set is the authority, and `src-tauri/tauri.conf.json`'s
 * `bundle.fileAssociations` is a PROMISE made against it: once an extension is
 * registered there, the OS offers Tandem as a handler and a double-click
 * launches the app with that path. An extension registered but missing here
 * fails silently — `maybeOpenStartupFile` swallows the open error by design and
 * falls through to `welcome.md`, so the user gets Tandem showing the wrong
 * document with no visible error (#1306). `tests/build/file-association-alignment.test.ts`
 * pins the two lists together.
 *
 * `.markdown` and `.htm` are aliases, not distinct formats — `detectFormat`
 * folds them into `md` and `html`. Adding an alias here without adding it to
 * `detectFormat` is worse than omitting it: the file would open, route to the
 * PLAINTEXT adapter, render its syntax literally, and then auto-save back
 * through `extractText` instead of `saveMarkdown`, rewriting the user's file.
 */
export const BASE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".html",
  ".htm",
  ".pmd", // Portable Markdown; no OS file association (PageMaker also uses .pmd)
]);

/**
 * The client's view of the allowlist. It reads the source literal because the
 * client bundle gets no define; the two are one const, so they cannot differ.
 */
/** The base set, plus `.docx` when `docxOn`. Each side passes its own flag reading. */
export function extensionsFor(docxOn: boolean): ReadonlySet<string> {
  return docxOn ? new Set([...BASE_EXTENSIONS, DOCX_EXTENSION]) : BASE_EXTENSIONS;
}

export const CLIENT_EXTENSIONS: ReadonlySet<string> = extensionsFor(DOCX_ENABLED);

/**
 * Delta-attribute key for an inline run holding verbatim markdown source
 * (footnoteReference, linkReference, imageReference, inline image, inline html).
 * MUST byte-match the Tiptap `RawMarkdownMark` name (`raw-markdown.ts`) or
 * y-prosemirror drops the run.
 */
export const RAW_MARKDOWN_MARK = "rawMarkdown";

/**
 * Delta-attribute key for a `.docx` footnote reference marker. MUST byte-match the
 * client `FootnoteRefMark` name (`footnote-ref.ts`) and the key `docx-html.ts` writes —
 * a one-char drift is silent XmlText deletion.
 */
export const FOOTNOTE_REF_MARK = "footnote-ref";

/**
 * Marks that new text does NOT pick up at their edge (#1823): the ProseMirror
 * `inclusive: false` set. Each one is a whole construct (verbatim markdown source, a
 * footnote reference), so text an edit or a keystroke puts beside one must stay
 * plain — a `rawMarkdown` run is emitted unescaped on save, so inheriting it would
 * turn the new text's `*` and `[` into markdown syntax.
 *
 * Server and client MUST agree: `tandem_edit` (`mcp/document-model.ts`) applies PM's
 * mark rules with this set, and the editor's `RawMarkdownMark` / `FootnoteRefMark`
 * declare `inclusive: false`, so typing, Accept and `tandem_edit` format alike.
 * `tests/client/edit-mark-parity.test.ts` fails if either side drifts. Links and
 * `code` stay inclusive, as Tiptap configures them.
 */
export const NON_INCLUSIVE_MARKS: ReadonlySet<string> = new Set([
  RAW_MARKDOWN_MARK,
  FOOTNOTE_REF_MARK,
]);

/**
 * Inline marks the `.docx` import path (`docx-html.ts#htmlToYDoc`) can emit onto
 * Y.XmlText. The client Tiptap schema MUST register a mark for every name here:
 * y-prosemirror's sync (`createTextNodesFromYText`) calls `schema.mark(name)` for
 * each delta attribute and, on an UNREGISTERED mark, its catch deletes the whole
 * offending Y.XmlText and propagates the deletion to disk — silent content loss,
 * not a crash. So this list is the contract the editor schema is tested against
 * (`tests/client/editor-schema-marks.test.ts`). Lives in shared (not docx-html)
 * so the client guard imports the real source rather than a drift-prone copy.
 * The markdown path (`mdast-ydoc.ts`) emits a different set (its core + the
 * `rawMarkdown` mark, already client-registered).
 */
export const DOCX_INLINE_MARKS = [
  "bold",
  "italic",
  "strike",
  "code",
  "link",
  "underline",
  "superscript",
  "subscript",
  // Footnote reference marker (#1123 Tier-A #3): `{ id, kind }` on mammoth's
  // verbatim `[N]`, so export can emit a real `<w:footnoteReference>`.
  FOOTNOTE_REF_MARK,
] as const;

// DEFAULT_FONT_BY_EXTENSION removed as a #887 follow-up: seeded defaults
// silently overrode the user's global editor-font choice for un-customized
// formats (changing Settings > Editor Font did nothing for .docx / .html /
// .txt until the user clicked every per-format radio group). The global
// setting is now the true default; `fontByExtension` is a sparse
// user-overrides map.

export const MAX_FILE_SIZE = 16 * 1024 * 1024; // 16 MB (#1982; yjs/provider.ts derives the sync caps)
export const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 days
/**
 * Revision of the document model a persisted session was written under (#1448).
 *
 * A session's `ydocState` is a bare `Y.encodeStateAsUpdate` — it carries the
 * document as it was ALREADY parsed, so a parser fix does not reach it. Without
 * a stamp a user who upgrades keeps every defect their pre-fix session baked in
 * (manufactured hard breaks, tightened lists, destroyed frontmatter) for up to
 * `SESSION_MAX_AGE`, and the fix effectively never ships to existing documents.
 *
 * A session stamped below this number is discarded on reopen in favour of a
 * fresh parse from the source file — unless it is `dirty` or an `upload://`
 * path, where the session is the only copy of the content and dropping it would
 * be the data loss the stamp exists to prevent.
 *
 * Bump this whenever a change to the load path makes an already-parsed Y.Doc
 * differ from what the same source file would produce now.
 *
 *   1 — pre-#1448 (implicit; absent field reads as 0, which is also stale)
 *   2 — #1448: whitespace/hardBreak, frontmatter, table alignment, list spread,
 *       code-span fences, line endings
 *   3 — #1754/#1755: markdown images keep their source; `.docx` stamps `droppedImages`.
 *   4 — #2775: `.pmd` links by reference and their definitions (raw blocks),
 *       GitHub table rows; an older session holds a definition as plain text.
 *   5 — PMD spec aad68c6: `.pmd` struck text (`~~x~~`), task boxes (`- [ ]`),
 *       GitHub tables without edge pipes; an older one holds escaped text.
 *   6 — `.md` math kept verbatim; an older session holds it stripped of backslashes.
 *   7 — #2362: a `.md` table's short rows are filled up with empty cells.
 */
export const DOCUMENT_MODEL_REVISION = 7;
export const TYPING_DEBOUNCE = 3000; // 3 seconds
export const DISCONNECT_DEBOUNCE_MS = 3000; // 3 seconds before showing "server not reachable"
export const PROLONGED_DISCONNECT_MS = 30_000; // 30 seconds before showing App-level disconnect banner

import type { HighlightColor } from "./types.js";

export const HIGHLIGHT_COLORS: Record<HighlightColor, string> = {
  yellow: "rgba(255, 235, 59, 0.3)",
  green: "rgba(76, 175, 80, 0.3)",
  blue: "rgba(33, 150, 243, 0.3)",
  pink: "rgba(236, 72, 153, 0.3)",
};

export const HIGHLIGHT_COLOR_VARS: Record<HighlightColor, string> = {
  yellow: "var(--tandem-highlight-yellow)",
  green: "var(--tandem-highlight-green)",
  blue: "var(--tandem-highlight-blue)",
  pink: "var(--tandem-highlight-pink)",
};

export function normalizeHighlightColor(color: string | null | undefined): HighlightColor {
  return color && color in HIGHLIGHT_COLORS ? (color as HighlightColor) : "yellow";
}

export const TANDEM_MODE_DEFAULT = "tandem" as const;
export const TANDEM_MODE_KEY = "tandem:mode";
export const TANDEM_SETTINGS_KEY = "tandem:settings";
// Panel-width localStorage keys.
//
// NOTE: these use legacy hyphen naming (vs the neighboring colon convention
// `tandem:mode`/`tandem:settings`) because they predate the colon scheme and
// changing the strings would invalidate every existing user's saved widths.
// Do not "fix" the style — the key string is the persistence contract.
//
// Right-side panel width is shared between the tabbed layout and any
// future left-panel variant. The left key only applies when the left
// panel is visible.
export const PANEL_WIDTH_KEY = "tandem-panel-width";
export const LEFT_PANEL_WIDTH_KEY = "tandem-left-panel-width";

export type PanelSide = "left" | "right";

/**
 * Maps a panel side to its localStorage key. Using a Record instead of two
 * bare constants makes the "both handles write to the same key" regression
 * (#228) structurally impossible — you can't accidentally map both sides to
 * the same value at a callsite.
 *
 * Uses `as const satisfies Record<PanelSide, string>` so the value type stays
 * as the literal strings rather than widening to `string` — this preserves
 * the persistence-key identity at every callsite while still enforcing
 * exhaustive coverage of `PanelSide`.
 */
export const PANEL_WIDTH_KEYS = {
  left: LEFT_PANEL_WIDTH_KEY,
  right: PANEL_WIDTH_KEY,
} as const satisfies Record<PanelSide, string>;
export const SELECTION_DWELL_DEFAULT_MS = 1000;
export const SELECTION_DWELL_MIN_MS = 500;
export const SELECTION_DWELL_MAX_MS = 3000;

// Large file thresholds
export const CHARS_PER_PAGE = 3_000;
export const LARGE_FILE_PAGE_THRESHOLD = 50;
export const VERY_LARGE_FILE_PAGE_THRESHOLD = 100;
export const CTRL_ROOM = "__tandem_ctrl__";

/** Y.Map key constants — centralized to prevent silent bugs from string typos. */
export const Y_MAP_ANNOTATIONS = "annotations";
export const Y_MAP_AWARENESS = "awareness";
export const Y_MAP_USER_AWARENESS = "userAwareness";
export const Y_MAP_MODE = "mode";
export const Y_MAP_MODE_LIVE = "modeLive"; // #1899, see `src/server/mode-liveness.ts`
export const Y_MAP_DWELL_MS = "selectionDwellMs";
export const Y_MAP_CHAT = "chat";
/** User-facing chat acknowledgement state. Separate from ChatMessage.read (AI inbox state). */
export const Y_MAP_CHAT_SEEN = "chatSeen";
export const Y_MAP_CHAT_SEEN_INITIALIZED = "initialized";
/**
 * #2360: which Claude answers in the user's own comment threads have been
 * shown, on CTRL_ROOM so every window shares it and so it stays out of each
 * document's Y.Doc (whose change epoch the inbox quiet-skip reads, and whose
 * annotations persist in the envelope). Keyed by reply id, valued with the
 * reply's timestamp so the cap can drop the oldest. Client-only: no server
 * observer reads it.
 */
export const Y_MAP_REPLY_SEEN = "replySeen";
/**
 * Entry in `Y_MAP_REPLY_SEEN`: an answer stamped before this time reads seen
 * without an entry of its own. Set when a window first finds CTRL synced
 * without one (rollout, or a lost CTRL session), and raised by the cap.
 */
export const Y_MAP_REPLY_SEEN_WATERMARK = "watermark";
/** Path-free document-id → filename history used by durable chat exports. */
export const Y_MAP_CHAT_DOCUMENT_NAMES = "chatDocumentNames";
/**
 * CTRL_ROOM streaming sidecar for in-flight Claude chat replies (#1340): one
 * `Y.Text` per streamed message, keyed by message id (the same entity-id
 * keying as `Y_MAP_CHAT` itself). Exists so token streaming costs O(delta) on
 * the wire instead of re-`set`ting the whole `ChatMessage` per flush (O(n²)).
 * Invariants every producer and reader inherits:
 *  - While an entry exists it is AUTHORITATIVE over `ChatMessage.text` for the
 *    same id — the chat row is deliberately stale mid-stream, and readers
 *    compose (`useChatState.refresh` overlays `yText.toString()`).
 *  - Process-transient: `finalizeClaudeChatMessage` folds the text into the
 *    chat row and deletes the entry. Durable snapshots never carry a LIVE
 *    entry — `persistCtrlSnapshot` folds outbound, `restoreCtrlDoc` sweeps
 *    inbound. (Deleted-entry tombstones remain in the encoded state, as with
 *    any Y.Map delete — the invariant is "no live entries", not byte-absence.)
 *  - Never empty. The update path returns before minting a sidecar for empty
 *    text, so an empty `Y.Text` here is malformed state from some other build:
 *    both folds DROP it instead of blanking the chat row it shadows.
 *  - Splice on code-point boundaries ONLY. `Y.Text.delete`/`insert` at a UTF-16
 *    offset inside a surrogate pair makes Yjs substitute U+FFFD on BOTH sides
 *    of the item split (`ContentString.splice`) — permanent CRDT corruption,
 *    not a render glitch. Clamp the split point like `updateClaudeChatMessage`
 *    does before writing.
 */
export const Y_MAP_CHAT_STREAM = "chatStream";
export const Y_MAP_DOCUMENT_META = "documentMeta";
export const Y_MAP_ANNOTATION_REPLIES = "annotationReplies";
/**
 * The bounds on a Claude reply's `answers` (#2360, ADR-054's PR A amendment):
 * the longest key one entry may hold, and how many entries one reply lists.
 * **Read by both the write and the durable schema**, so a reply accepted
 * live is never dropped at reload by `normalizeReply` (#1295 L3's class). A
 * key over the bound is not listed and an entry past the cap is not listed:
 * both stay owed, which fails safe. Keys are `c:<editedAt>` and `r:<replyId>`.
 */
export const THREAD_ANSWER_KEY_MAX = 128;
export const THREAD_ANSWERS_MAX = 256;
export const Y_MAP_SAVED_AT_VERSION = "savedAtVersion";
export const Y_MAP_AUTHORSHIP = "authorship";
// Y.Map sub-keys: userAwareness
export const Y_MAP_SELECTION = "selection";
export const Y_MAP_ACTIVITY = "activity";
/**
 * CTRL_ROOM's ownership composer summary (#2358 PR 5a-3; ownership design
 * §10.2), an `OwnershipSummary` (`shared/ownership-published.ts`). Written only
 * by a flag-on HTTP-mode server with a launcher, under `withInternal`, from
 * `src/server/ownership-publish.ts`; a client write to it is restored from
 * server state (ownership design §10.3). A dark server never writes it.
 */
export const Y_MAP_OWNERSHIP_SUMMARY = "ownershipSummary";
/**
 * CTRL_ROOM's per-message ownership facts (#2358 PR 5d; ownership design
 * §6.5, §10.2), a `PublishedChatOwners` (`shared/ownership-published.ts`):
 * each unanswered user chat message's holder, how it holds it, whether
 * Release and Assign apply, and its pickup and stall clock. Written only by a
 * flag-on server (both transports), under `withInternal`, from
 * `src/server/ownership-publish.ts`; a client write to it is restored from
 * server state (ownership design §10.3). A dark server never writes it.
 */
export const Y_MAP_OWNERSHIP_CHAT = "ownershipChat";
// Y.Map sub-keys: awareness (Claude focus)
export const Y_MAP_CLAUDE = "claude";
// Y.Map sub-keys: documentMeta
export const Y_MAP_OPEN_DOCUMENTS = "openDocuments";
export const Y_MAP_ACTIVE_DOCUMENT_ID = "activeDocumentId";
export const Y_MAP_ACTIVE_DOCUMENT_EPOCH = "activeDocumentEpoch";
export const Y_MAP_READ_ONLY = "readOnly";
export const Y_MAP_STORE_READ_ONLY = "storeReadOnly";
/**
 * Per-document external-conflict state (#1069; every format since #1238). Holds an
 * `ExternalConflictState` (see shared/types.ts) while the document's unsaved
 * Y.Doc edits diverge from the on-disk source; absent otherwise. Written via
 * `withInternal` (server metadata); cleared on resolve / reload / explicit save.
 */
export const Y_MAP_EXTERNAL_CONFLICT = "externalConflict";
/**
 * Per-document "this file is read-only on disk" prompt (#2273). Holds a
 * `ReadOnlyFileState` (see shared/types.ts) while a save has been refused
 * because the file is not writable; absent otherwise. A MIRROR of server
 * memory (`documents/read-only-file.ts`) for the banner to render — any WS
 * peer can write this map, so the server never decides anything from it.
 */
export const Y_MAP_READ_ONLY_FILE = "readOnlyFile";
/** Whether comments go into this `.pmd` (`PmdCommentsState`): the server's mirror, never an answer. */
export const Y_MAP_PMD_COMMENTS = "pmdComments";
/**
 * Per-document docx fidelity report (#1145, `.docx` only). Holds a
 * `FidelityReport` (see shared/types.ts): Word features mammoth dropped on
 * import (`importLosses`, set at open / force-reload / file-watcher reload) and
 * what the export downgraded on the most recent save (`exportDowngrades`). The
 * client renders a calm, self-erasing notice while either list is non-empty.
 * No observer is attached to the per-document `documentMeta` map (durable-sync
 * watches only annotations/replies; the only `documentMeta` channel observer is
 * `ctrl-meta` on CTRL_ROOM), so the write is inert at any origin — server
 * write-only, client read-only.
 */
export const Y_MAP_FIDELITY_REPORT = "fidelityReport";
/**
 * Per-document reconstructed Word footnote bodies (#1123 Tier-A #3 PR 2, `.docx`
 * only). Holds `Record<string, FootnoteBody>` (see shared/types.ts) keyed by the
 * OOXML footnote id, written off-fragment under Y_MAP_DOCUMENT_META so the inline
 * `[N]` marker stays offset-neutral (a footnote body is not document body text).
 * Written as a WHOLE-VALUE replace at import (so a force-reload of a doc with
 * fewer footnotes can't leave stale ids) and read by the exporter to emit real
 * `<w:footnote>` parts. Same inertness as Y_MAP_FIDELITY_REPORT: no observer on
 * per-document documentMeta, so the write is server-only, client/Claude-invisible.
 */
export const Y_MAP_FOOTNOTE_BODIES = "footnoteBodies";
/**
 * The line ending this document arrived with — `"\r\n"` or `"\n"` (#1448 W2).
 * Written off-fragment under Y_MAP_DOCUMENT_META at load and consumed at save,
 * so a Windows-authored file goes back to disk with the endings it came with.
 *
 * The model itself is ALWAYS LF: a `\r` inside a `Y.XmlText` would be a
 * character every coordinate system counts and no editor shows, so it would
 * shift flat offsets, ProseMirror positions and RelativePositions apart from
 * what the user sees. Normalizing at the boundary and restoring at the boundary
 * keeps one representation inside and honours the file's own on disk.
 *
 * Same inertness as Y_MAP_FIDELITY_REPORT and Y_MAP_FOOTNOTE_BODIES: no
 * observer on per-document documentMeta, so the write is server-only and
 * client/Claude-invisible.
 */
export const Y_MAP_LINE_ENDING = "lineEnding";
/**
 * Whether this document's file began with a UTF-8 BOM (U+FEFF) (#1823).
 *
 * Stripped before the parser sees the text and re-prepended at save, exactly
 * like Y_MAP_LINE_ENDING. A BOM left in the parsed text becomes a character in
 * the first text node and shifts EVERY flat offset by one — an annotation-
 * coordinate bug, not a formatting one — which is why it is recorded
 * off-fragment rather than carried in the body.
 *
 * Same inertness as Y_MAP_LINE_ENDING for the channel and durable-sync
 * subsystems: there is no observer on per-document documentMeta. Not
 * client-invisible, though — that map syncs to every connected browser over
 * Hocuspocus, and the client reads `readOnly` / `fileName` / `format` from it.
 */
export const Y_MAP_BOM = "bom";
/**
 * Per-document mirror of the server's authoritative unsaved-edits flag (#1447).
 * `true` while the Y.Doc body holds edits that are not yet on disk.
 *
 * The source of truth stays module state in `src/server/documents/dirty.ts`
 * (`version > savedVersion`); this key is a projection of it, published ONLY on
 * a transition of that boolean, so a keystroke stream costs at most one write
 * per save cycle. Written via `withInternal` — this is a server metadata
 * broadcast, the same class as `broadcastOpenDocs` (document-service.ts).
 *
 * Why it exists: before it, the client's tab-dirty heuristic reset to clean
 * 500 ms after mount, so an MCP edit that landed BEFORE any browser/WebView
 * attached was absorbed into the "clean" baseline and the tab showed no unsaved
 * dot over genuinely unpersisted work. The client cannot derive this — the
 * initial CRDT sync and a pre-attach edit are the same bytes to it.
 *
 * NOT published for `source: "upload"` docs (scratchpads/uploads): they can
 * never be persisted to disk without a Save As promotion, so a mirrored `true`
 * would be a dot with no code path able to clear it.
 *
 * Same inertness as Y_MAP_FIDELITY_REPORT / Y_MAP_LINE_ENDING: the dirty
 * observer watches the body XmlFragment only, so this off-fragment write cannot
 * feed back into the flag it mirrors, and there is no server-side observer on
 * per-document documentMeta (the only documentMeta channel observer is
 * `ctrl-meta`, on CTRL_ROOM). Server write-only, client read-only.
 */
export const Y_MAP_DIRTY = "dirtyState";

export const AUTHORSHIP_TOGGLE_KEY = "tandem:showAuthorship";
/**
 * Per-type annotation decoration visibility, mirrored from settings so the
 * ProseMirror plugin can read it at init before any Svelte effect runs.
 * Value is `JSON.stringify({ comment, highlight, note })` carrying the
 * *effective* booleans (master mute already folded in). Replaces the v8-era
 * single `tandem:showAnnotationDecorations` flag (#596 → 1.13 per-type split).
 */
export const DECORATION_VISIBILITY_KEY = "tandem:decorationVisibility";

export const RECENT_FILES_KEY = "tandem:recentFiles";
export const RECENT_FILES_CAP = 20;

export const USER_NAME_KEY = "tandem:userName";
export const USER_NAME_DEFAULT = "You";
export const USER_NAME_EVENT = "tandem:user-name-changed";
export const USER_NAME_MAX_LEN = 40;

// Toast notifications
export const TOAST_DISMISS_MS = { error: 8000, warning: 6000, info: 4000 } as const;
export const MAX_VISIBLE_TOASTS = 5;
export const NOTIFICATION_BUFFER_SIZE = 50;

// Activity center — persistent notification tray (sub-PR 1.10).
// NOTE: NOT "tandem:activity" — that would shadow the Y_MAP_ACTIVITY = "activity"
// Y.Map sub-key above. This is a localStorage key for the client-side tray history.
export const ACTIVITY_HISTORY_KEY = "tandem:activityHistory";
export const ACTIVITY_HISTORY_CAP = 50;
// Tray-side TTL for info-severity items. Deliberately decoupled from
// TOAST_DISMISS_MS.info: tied together, an info item left the tray the moment
// its toast vanished, so the tray never answered "I missed the toast — what
// just happened?". Warnings/errors persist until dismissed; coalescing + the
// cap keep ambient SSE info from flooding the tray in the meantime.
export const ACTIVITY_INFO_TTL_MS = 5 * 60_000;

/**
 * How long an unanswered message waits before the editor says so (D-5).
 *
 * Minutes, not seconds, and the reason is not caution for its own sake: a model
 * that is working polls. The shipped skill instructs `tandem_checkInbox` every
 * 2–3 tool calls, so an active turn clears an outstanding forward on its own
 * almost immediately. A climbing wait therefore means nothing is polling AND
 * nothing is waking — the real symptom. What is left is a long generation that
 * calls no tools at all, and two minutes clears that comfortably while still
 * being short enough that the user has not yet concluded the product is broken.
 */
export const DELIVERY_STALL_MS = 2 * 60_000;

// Onboarding tutorial
export const TUTORIAL_COMPLETED_KEY = "tandem:tutorialCompleted";
// The getting-started checklist's ticks, so a reload or restart keeps them (#1711).
export const TUTORIAL_PROGRESS_KEY = "tandem:tutorialProgress";
// Load-bearing: useTutorial.svelte.ts uses this prefix to exclude tutorial
// SEEDS from "user-authored annotation" detection. The tutorial note and
// highlight carry author="user" (ADR-027: notes are the user's; #1725: so are
// highlights), so the prefix is the ONLY thing distinguishing a seed from a
// real user annotation. Renaming this constant without updating
// useTutorial.svelte.ts would silently re-introduce the step-1 auto-advance
// bug from PR #621 PR-A2b.
export const TUTORIAL_ANNOTATION_PREFIX = "tutorial-";
/**
 * Prefix of the deterministic ids minted for imported Word comments and their
 * replies (`import-<hash>` / `import-reply-<hash>`, `file-io/docx-comments.ts`).
 * The id is a content hash, so re-importing the same file re-creates the same
 * id — which is why neither boot GC pass (compaction, the orphan sweep) drops
 * a tombstone with this prefix or `TUTORIAL_ANNOTATION_PREFIX` (#2009): the
 * tombstone is the only memory that the user deliberately deleted it.
 */
export const IMPORT_ANNOTATION_ID_PREFIX = "import-";
/** Persists "user skipped the Cowork onboarding step" across sessions. */
export const COWORK_ONBOARDING_SKIPPED_KEY = "tandem:coworkOnboardingSkipped";
/** Polling interval for `cowork_get_status` while the consumer is active. */
export const COWORK_STATUS_POLL_MS = 30_000;
/** Debounce interval for the "Re-scan workspaces" button. */
export const COWORK_RESCAN_DEBOUNCE_MS = 2_000;

// Channel / event queue
/**
 * Id prefix for the synthetic Solo→Tandem release wake (WS-A2).
 *
 * `emitModeReleaseWake` mints `annotationId: \`${MODE_RELEASE_WAKE_ID_PREFIX}…\``
 * in a namespace disjoint from real annotation ids, so the wake can never
 * mis-stamp a real held item's `alreadyPushed` hint. The SSE consumer ALSO
 * matches on it, to exempt the wake from the Solo suppression gate — the gate
 * reads a stale mode cache and would otherwise eat the one event the release
 * exists to deliver. Shared here because a drifted literal silently re-breaks
 * that release with no test failure on either side.
 */
export const MODE_RELEASE_WAKE_ID_PREFIX = "wake_";

export const CHANNEL_EVENT_BUFFER_SIZE = 200;
export const CHANNEL_EVENT_BUFFER_AGE_MS = 60_000; // 60 seconds
export const CHANNEL_SSE_KEEPALIVE_MS = 15_000; // 15 seconds
export const CHANNEL_MAX_RETRIES = 5;
export const CHANNEL_RETRY_DELAY_MS = 2_000;

// Channel shim per-request timeouts. Mirror the monitor pattern (#364) so a
// half-open Tandem server can't wedge `tandem_reply` or the event-bridge SSE
// handshake / awareness / mode / error-report POSTs.
// Intentionally separate constants per endpoint so a slow endpoint doesn't
// hold up a faster one — and so log lines name a meaningful threshold.
export const CHANNEL_CONNECT_FETCH_TIMEOUT_MS = 10_000; // /api/events handshake
export const CHANNEL_SSE_INACTIVITY_TIMEOUT_MS = 60_000; // No-bytes watchdog on SSE body
export const CHANNEL_MODE_FETCH_TIMEOUT_MS = 2_000; // /api/mode cache refresh
export const CHANNEL_AWARENESS_FETCH_TIMEOUT_MS = 5_000; // /api/channel-awareness POST
export const CHANNEL_ERROR_REPORT_TIMEOUT_MS = 3_000; // /api/channel-error POST on exit
export const CHANNEL_REPLY_FETCH_TIMEOUT_MS = 5_000; // /api/channel-reply (tandem_reply)
// Bound the SSE buffer so a misbehaving server that never emits frame
// boundaries can't wedge the bridge with unbounded string growth.
export const CHANNEL_MAX_SSE_BUFFER_BYTES = 1_000_000;

/** Auth token filename inside the app-data directory. */
export const TOKEN_FILE_NAME = "auth-token";

/** Default MCP bind host — loopback only by default. */
export const DEFAULT_BIND_HOST = "127.0.0.1";

/** Env var name to opt in to unauthenticated LAN binding. */
export const TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV = "TANDEM_ALLOW_UNAUTHENTICATED_LAN";

/**
 * Env var name to suppress the integration-wizard first-run auto-open.
 * Used by the E2E harness (Playwright) so wizard modals don't cover
 * unrelated editor surfaces. The integration-wizard.spec.ts test itself
 * does NOT set this — it exercises the manual-reopen affordance.
 */
export const TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV = "TANDEM_DISABLE_FIRST_RUN_WIZARD";

/** Tauri WebView origin hostname — must be accepted alongside localhost. */
export const TAURI_HOSTNAME = "tauri.localhost";

/**
 * Linux Tauri WebView origin. On Linux the WebView serves content from the
 * custom `tauri://` scheme (origin `tauri://localhost`), not `http://tauri.localhost`
 * as on Windows. The `tauri://` scheme is non-network and served only by the
 * Tauri runtime's own WebView, so no remote page can forge this origin — it is
 * the unforgeable Linux analog of the trusted Windows origin. Match the exact
 * string only (never a `tauri://*` wildcard).
 */
export const TAURI_LINUX_ORIGIN = "tauri://localhost";

// Zoom persistence (Tauri desktop)
export const ZOOM_STORAGE_KEY = "tandem:zoomLevel";
export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 2.0;
export const ZOOM_DEFAULT = 1.0;

// --- Disk-save eligibility by format ---
//
// Shared because a second hand-maintained list drifts: the server gates saves and
// the restore prompt on these, and the conflict banner's copy branches on them so
// it never offers to "keep" edits for a format it can't write back (#1238).
//
// Three tiers, the restore prompt needs all three: "autosave will persist these edits
// on its own" (`.md`/`.txt`), "only an explicit save will" (`.docx`, `.pmd`), and
// "nothing ever will" (`.html`). Since #1798 the third tier also opens READ-ONLY,
// so "you cannot edit this" and "there is no unsaved work here worth protecting"
// are no longer the same `readOnly` bit; `mayHoldUnsavedWork` below is the second.

/** Formats eligible for disk auto-save (adapter.save defined && not binary). */
export const AUTO_SAVE_FORMATS: ReadonlySet<string> = new Set(["md", "txt"]);

/**
 * Binary formats that write back via `adapter.saveBinary` + `atomicWriteBuffer`
 * (#576). EXPLICIT-SAVE-ONLY: deliberately disjoint from `AUTO_SAVE_FORMATS` so
 * the 60s auto-save timer never round-trips a lossy `.docx` import back to disk.
 * The protective layer for `.docx` is "never overwrite without an explicit
 * user save" (supersedes ADR-004's read-only default).
 */
export const BINARY_SAVE_FORMATS: ReadonlySet<string> = new Set(["docx"]);

// Saved only on an explicit Save (autosave skips them, `EXPLICIT_ONLY`); `.pmd`: Bryan, 2026-12-15.
export const EXPLICIT_SAVE_FORMATS: ReadonlySet<string> = new Set(["docx", "pmd"]);

/**
 * Every format with SOME path back to disk. `.html` is the one supported format
 * in none — `saveDocumentToDisk` refuses it outright — so "keep my edits" there
 * means "keep them in this session only".
 */
export const SAVEABLE_FORMATS: ReadonlySet<string> = new Set([
  ...AUTO_SAVE_FORMATS,
  ...EXPLICIT_SAVE_FORMATS, // includes BINARY_SAVE_FORMATS
]);

/**
 * True when discarding this document's unsaved edits (a reload, a restore, a
 * close) keeps them first as a backup Version history can restore (ADR-057):
 * a `.md`/`.txt` opened from disk and not read-only, i.e. exactly where "what
 * the next autosave would write" exists, or a `.pmd` (its body, as Markdown). The server's keeps
 * (`documents/keep-unsaved.ts`) and the editor's copy that promises them read
 * this one predicate, so neither can say the edits are kept where they are not.
 */
export function keepsUnsavedEditsOnDiscard(doc: {
  format: string;
  source: string;
  readOnly?: boolean;
}): boolean {
  const kept = AUTO_SAVE_FORMATS.has(doc.format) || doc.format === "pmd";
  return doc.source === "file" && doc.readOnly !== true && kept;
}

/**
 * True when the compare view can show this document beside the file on disk
 * or a backup (ADR-057 PR 4): plain text on both sides, from a real file. The
 * server's `GET /api/document/compare` and the conflict banner's Compare
 * button read this one predicate.
 */
export function canCompareWithDisk(doc: {
  format: string;
  source: string;
  readOnly?: boolean;
}): boolean {
  // Compare shows "the document as saving would write it" (`adapter.save`), so
  // only for autosaving text: a `.pmd`'s bytes need the file and the worker.
  return keepsUnsavedEditsOnDiscard(doc) && AUTO_SAVE_FORMATS.has(doc.format);
}

/**
 * True when a document may be holding edits that are not on disk — so it keeps
 * the synthesized restore prompt and the dirty external-conflict flag.
 *
 * This is NOT "can the user edit it". A format with no save path (#1798,
 * `.html`) is read-only for editing purposes and STILL carries restored
 * unsaved work: the restore prompt is what writes the conflict flag, and
 * `closeDocumentById` preserves the session only while a conflict is pending,
 * so suppressing the prompt deletes the edits on tab close. The tiers are
 * saveable / unsaveable-but-protected / explicitly read-only; `readOnly` alone
 * no longer distinguishes the last two.
 *
 * Uploads stay in the reload-freely tier. The disjunct is unreachable from both
 * of today's two callers — the restore gate is always passed `source: "file"`,
 * and uploads never get a watcher, so the watcher gate never sees one. It is
 * here so the predicate stays correct for a future caller that does pass an
 * upload. #1447's rationale (a dot no code path can clear) is why uploads
 * belong in that tier at all: they can be PROMOTED via Save As, which `.html`
 * cannot.
 *
 * Known aliasing: an explicitly-read-only `.html` (`POST /api/open` with
 * `readOnly: true`) returns true here, because `OpenDoc` does not persist WHY
 * a document is read-only. The direction is the safe one — it keeps the
 * prompt, which is the non-destructive side.
 */
export function mayHoldUnsavedWork(doc: {
  readOnly: boolean;
  format: string;
  source: string;
}): boolean {
  return !doc.readOnly || (doc.source !== "upload" && !SAVEABLE_FORMATS.has(doc.format));
}
