/**
 * Shared wire contract for the integration setup wizard.
 *
 * Both the client (wizard UI) and the server (`src/server/integrations/`)
 * import from here so:
 *   - The Zod schema on the server (`schema.ts`) and the plain TS types on
 *     the client agree on the wire format.
 *   - API path strings live in one place — rename hits one file.
 *
 * The server's Zod schema is the runtime source of truth; this module
 * contains the type witnesses + constants. A compile-time test in
 * `tests/server/integrations/contract.test.ts` (added in the same PR)
 * asserts that `z.infer<typeof IntegrationsFileSchema>` is assignable to
 * `IntegrationsFile` here, so the two stay in sync.
 */

import type { TandemClaudeAfterSetup } from "../launcher/contract.js";
import type { ERROR_CODE_OWN_WINDOW_ONLY } from "../models/contract.js";
import type { CodexNeededTool } from "./codex-entry-lines.js";
import type { EntryCurrency } from "./entry-currency.js";

// --- API paths ---------------------------------------------------------------

export const API_INTEGRATIONS_EXISTING = "/api/integrations/existing";
export const API_INTEGRATIONS = "/api/integrations";
export const API_INTEGRATIONS_APPLY = "/api/integrations/apply";
export const API_INTEGRATIONS_FIRST_RUN = "/api/integrations/first-run-needed";
/** The v1.0 walkthrough's **Keep this setup** (#2198): records the walkthrough
 * as done and writes nothing else. */
export const API_INTEGRATIONS_WALKTHROUGH_CONFIRM = "/api/integrations/walkthrough-confirm";
/** Server registers as `:ref`; clients fill in the ref. */
export function apiIntegrationsSecretPath(ref: string): string {
  return `/api/integrations/secrets/${encodeURIComponent(ref)}`;
}

/** Where a local model's API key is saved and removed (#659, #2778). The server
 * keeps it in `model-keys.json`; DELETE also clears a cloud key an earlier
 * version put in the keychain (`tandem-models`). */
export function apiModelsSecretPath(ref: string): string {
  return `/api/models/secrets/${encodeURIComponent(ref)}`;
}

// --- Schema version ----------------------------------------------------------

export const INTEGRATIONS_SCHEMA_VERSION = 5 as const;

// --- Integration kinds (mirrors src/server/integrations/schema.ts v5 union) --

/**
 * Per-integration apply intent (added in v3). Controls whether
 * `POST /api/integrations/apply` writes this entry to the client's config:
 *   - `"create"` (default for claude-code/desktop/opencode/codex): write the entry.
 *   - `"update"`: same as create, but the wizard surfaced a diff against
 *     an existing entry that the user confirmed.
 *   - `"skip"`: persist Tandem's knowledge of the integration but don't
 *     write/overwrite the client's config (preserves user-edited entries the
 *     wizard couldn't validate, or `other-mcp` entries Tandem can't apply).
 *
 * `other-mcp` integrations are constrained to `"skip"` by the schema —
 * Tandem doesn't know how to write arbitrary third-party MCP configs.
 */
export type ApplyIntent = "create" | "update" | "skip";

export interface ClaudeCodeIntegration {
  kind: "claude-code";
  id: string;
  label: string;
  configPath: string;
  transport: "http";
  url: string;
  tokenSecretRef?: string;
  apply?: ApplyIntent;
  /**
   * Optional cwd for the auto-spawned Claude child (PR #477 PR-4 auto-launcher).
   * Default: user's home directory. Per-integration so users with multiple
   * Claude installations (e.g., one for work, one for personal) can pin each
   * to a different project root. Absolute paths only.
   */
  workingDirectory?: string;
}

export interface ClaudeDesktopIntegration {
  kind: "claude-desktop";
  id: string;
  label: string;
  configPath: string;
  transport: "stdio";
  nodeBinary?: string;
  tokenSecretRef?: string;
  apply?: ApplyIntent;
}

export interface OpenCodeIntegration {
  kind: "opencode";
  id: string;
  label: string;
  configPath: string;
  transport: "http";
  url: string;
  tokenSecretRef?: string;
  apply?: ApplyIntent;
  /** Optional cwd for managed `opencode acp` sessions (ADR-060). Absolute paths only. */
  workingDirectory?: string;
}

/** A Codex the user runs themselves. Its entry holds no token, and the address
 * written is always this server's own, never the `url` saved here. */
export interface CodexIntegration {
  kind: "codex";
  id: string;
  label: string;
  configPath: string;
  transport: "http";
  url: string;
  tokenSecretRef?: string;
  apply?: ApplyIntent;
}

export interface OtherMcpIntegration {
  kind: "other-mcp";
  id: string;
  label: string;
  transport: "http" | "stdio";
  /** Required when `transport === "http"`. */
  url?: string;
  configPath?: string;
  tokenSecretRef?: string;
  /** Constrained to `"skip"` — Tandem cannot apply arbitrary MCP configs. */
  apply?: "skip";
}

export type IntegrationConfig =
  | ClaudeCodeIntegration
  | ClaudeDesktopIntegration
  | OpenCodeIntegration
  | CodexIntegration
  | OtherMcpIntegration;

export interface IntegrationsFile {
  schemaVersion: typeof INTEGRATIONS_SCHEMA_VERSION;
  integrations: IntegrationConfig[];
  defaultIntegrationId?: string;
}

// --- Existing-entries reader (mirrors src/server/integrations/existing-config.ts) ---

export type ExistingConfigReadStatus = "ok" | "missing" | "malformed" | "error";

/** The assistants setup can connect. Every list of them derives from this one. */
export const TARGET_KINDS = ["claude-code", "claude-desktop", "opencode", "codex"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const TARGET_NAMES: Record<TargetKind, string> = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  opencode: "OpenCode",
  codex: "Codex",
};

export const isTargetKind = (kind: unknown): kind is TargetKind =>
  (TARGET_KINDS as readonly unknown[]).includes(kind);

/** The assistants that are not Claude. */
export type OtherClientKind = Exclude<TargetKind, "claude-code" | "claude-desktop">;

export const isOtherClient = <T extends { kind: TargetKind }>(
  target: T,
): target is T & { kind: OtherClientKind } =>
  target.kind !== "claude-code" && target.kind !== "claude-desktop";

export interface DetectedTarget {
  label: string;
  configPath: string;
  kind: TargetKind;
}

/**
 * The MCP entry shape Tandem's auto-config writes today. PR 3a's
 * `existing-config.ts` reads but does not validate field types; consumers
 * MUST treat fields as unknown until they re-validate.
 */
export interface McpEntry {
  type?: string;
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * Per-entry validation outcome. The wizard pre-sets `apply: "skip"` for
 * non-`"valid"` entries so unrecognized commands / non-loopback URLs are
 * never silently re-written by Tandem.
 */
export type EntryValidationStatus =
  | "valid"
  | "invalid-shape"
  | "invalid-url"
  | "invalid-command"
  | "invalid-args";

export interface EntryValidation {
  status: EntryValidationStatus;
  reason?: string;
}

/**
 * Whether Tandem has ANY real-time push transport for a client kind — a static
 * fact of the target, known before anything runs.
 *
 * A two-member string union rather than a boolean, and the asymmetry between
 * the members is the whole contract. It mirrors `PushDelivery`
 * (`client/hooks/useAiReadiness.svelte.ts`) and the rule stated in
 * `server/mcp/routes/health.ts`: only the negative half is sound.
 *
 *   - `"none"`     — structurally nothing can notify this client. Sound; safe
 *                    to say out loud to a user.
 *   - `"possible"` — a transport EXISTS for this client. It does NOT mean push
 *                    works: the channel shim registers by default for Claude
 *                    Code and then silently discards every notification unless
 *                    the host negotiated `claude/channel`
 *                    (`docs/spikes/connection-honesty-findings.md` A5/A7).
 *                    Never render this as a promise.
 *
 * Never widen it to a boolean. `if (!support)` would compile, read as "no
 * push", and fire on any future third member; every string is truthy, so that
 * mistake stops type-checking instead. Same lesson `AI_CTA` and `PushDelivery`
 * record.
 */
export type TargetPushSupport = "none" | "possible";

/**
 * The single source of truth for "can Tandem notify this client at all?".
 *
 * `shouldRegisterChannelShim` (`server/integrations/apply.ts`) gates on this,
 * and the wizard's Done screen renders off it, so the config Tandem writes and
 * the sentence it shows the user cannot drift apart. Before this existed the
 * fact was a bare `targetKind === "claude-desktop"` inside a server function
 * the UI could not see — which is why a Claude Desktop user was told nothing
 * and discovered it by being ignored (#1299).
 *
 * Claude Desktop is the stdio path: `buildMcpEntries` emits an absolute Node
 * binary running the bundled stdio bridge (falling back to `npx … mcp-stdio`
 * only when no absolute pair can be built) and `shouldRegisterChannelShim`
 * hard-refuses the `tandem-channel`
 * entry, so there is no shim; the supervisor's stdin wake needs a Claude Code
 * child it spawned; and the plugin monitor rides Claude Code's plugin host.
 *
 * SCOPE, deliberately narrow: this is a claim about the MCP client config the
 * wizard writes for this target, not a claim about the whole machine. The
 * Cowork sub-view of that same wizard writes Cowork's own plugin registry
 * (`src-tauri/src/cowork_installer.rs`), and while it installs only the
 * `mcp-stdio` server into `installed_plugins.json` — no channel entry, no
 * monitor — it does add `tandem@tandem` to `enabledPlugins` alongside a
 * marketplace pointing at this repo, whose `.claude-plugin/plugin.json` DOES
 * declare both. Whether a Cowork guest ever resolves and activates those is
 * unverified: ADR-028's Sub-task D gate is still open. If it is ever confirmed,
 * this predicate needs a Cowork-aware third state — not a quiet flip to
 * `"possible"`, which would re-hide the fact rather than correct it.
 */
export function targetPushSupport(kind: DetectedTarget["kind"]): TargetPushSupport {
  return kind === "claude-code" ? "possible" : "none";
}

/** What the user's Codex settings let it do with Tandem's tools. Names from
 * Tandem's own list only, never text out of the file. */
export interface CodexPermissions {
  /** Tools it needs to answer you but stops to ask about, so a woken Codex waits unseen. */
  asksBefore: CodexNeededTool[];
  /** Tools it needs to answer you that the settings hide from it. */
  hidden: CodexNeededTool[];
  /** The settings let it edit documents without asking. */
  editsWithoutAsking: boolean;
}

/**
 * What the user has to do in `config.toml`, because Tandem won't or can't:
 * - `add`: add the whole entry.
 * - `add-inline`: add it inside the braces of `mcp_servers = { … }`, where a
 *   table of its own would make the file unreadable to Codex.
 * - `approve`: add the approvals in `asksBefore`.
 * - `start-over`: delete the entry and connect again. Adding lines to it would
 *   leave a file Codex can't read.
 */
export type CodexHandEdit = "add" | "add-inline" | "approve" | "start-over";

export interface ExistingMcpInstall {
  target: DetectedTarget;
  status: ExistingConfigReadStatus;
  tandemEntry?: McpEntry;
  tandemValidation?: EntryValidation;
  channelEntry?: McpEntry;
  channelValidation?: EntryValidation;
  /** Is the entry one this build would write differently (#1610)? Enum-only. */
  tandemCurrency?: EntryCurrency;
  channelCurrency?: EntryCurrency;
  /** OpenCode and Codex: the entry is switched off in the client's settings. */
  tandemDisabled?: true;
  /** The file the user has to edit because Tandem won't. */
  manualEditFile?: "opencode.json" | "opencode.jsonc" | "config.toml";
  /** Codex only, when it has a Tandem entry. */
  codexPermissions?: CodexPermissions;
  codexHandEdit?: CodexHandEdit;
  errorMessage?: string;
}

// --- HTTP error codes the server can return on integrations routes ----------

/** Returned in JSON body when the wizard should surface env-var fallback UX. */
export const ERROR_CODE_KEYCHAIN_UNAVAILABLE = "KEYCHAIN_UNAVAILABLE";
/**
 * Returned when `integrations.json` on disk carries a schemaVersion this build
 * does not support — a downgrade (#1792). Distinguished from a generic 500 so
 * the wizard and Settings tab can tell the user what to do about it.
 */
export const ERROR_CODE_INTEGRATIONS_FUTURE_SCHEMA = "INTEGRATIONS_FUTURE_SCHEMA";
/** Returned when POST /api/integrations payload fails Zod validation. */
export const ERROR_CODE_INVALID_INTEGRATIONS_FILE = "INVALID_INTEGRATIONS_FILE";
/** Returned when POST /api/integrations/secrets/:ref payload is malformed. */
export const ERROR_CODE_INVALID_SECRET = "INVALID_SECRET";
/** Returned by POST /api/integrations/apply when the request body fails validation. */
export const ERROR_CODE_INVALID_APPLY_REQUEST = "INVALID_APPLY_REQUEST";
/** Returned by POST /api/integrations/apply when the persisted file is malformed. */
export const ERROR_CODE_INVALID_PERSISTED_FILE = "INVALID_PERSISTED_FILE";
/** Returned by POST /api/integrations/apply when the confirmation nonce doesn't match. */
export const ERROR_CODE_INVALID_NONCE = "INVALID_NONCE";
/** Returned by POST /api/integrations/apply when Origin header isn't allowlisted. */
export const ERROR_CODE_BAD_ORIGIN = "BAD_ORIGIN";
/** Returned by POST /api/integrations/apply when a concurrent apply is in flight. */
export const ERROR_CODE_APPLY_IN_PROGRESS = "APPLY_IN_PROGRESS";
/** Returned by POST /api/integrations/walkthrough-confirm when no walkthrough is owed. */
export const ERROR_CODE_WALKTHROUGH_NOT_PENDING = "WALKTHROUGH_NOT_PENDING";
/** Returned by POST /api/integrations/walkthrough-confirm when the body names
 * another server version — a tab left open across an upgrade: reload it. */
export const ERROR_CODE_WALKTHROUGH_VERSION_MISMATCH = "WALKTHROUGH_VERSION_MISMATCH";

// --- Apply endpoint response types ------------------------------------------

/** Per-integration outcome from POST /api/integrations/apply. */
export type ApplyItemStatus = "applied" | "skipped" | "error";

export const ERROR_CODE_TARGET_NOT_DETECTED = "TARGET_NOT_DETECTED";
export const ERROR_CODE_SECRET_MISSING = "SECRET_MISSING";
export const ERROR_CODE_OTHER_MCP_NOT_APPLICABLE = "OTHER_MCP_NOT_APPLICABLE";
export const ERROR_CODE_PATH_REJECTED = "PATH_REJECTED";
export const ERROR_CODE_WRITE_FAILED = "WRITE_FAILED";
/**
 * The largest client config any Tandem writer reads (#1801): `applyConfig`,
 * the boot sweep's `readConfigForMutation`, and `tandem doctor`'s note that a
 * larger one is left alone. `apply.ts` re-exports it as `MAX_CONFIG_BYTES`.
 */
export const MAX_CLIENT_CONFIG_BYTES = 16 * 1024 * 1024;

/** The config exceeded `MAX_CONFIG_BYTES` and was left untouched (#1801). */
export const ERROR_CODE_CONFIG_TOO_LARGE = "CONFIG_TOO_LARGE";
/** The config was not a JSON object Tandem can rewrite — it did not parse, or
 *  it parsed to a non-object root / non-object `mcpServers` — and was left
 *  untouched (#1802). One code for both because the remedy is the same: fix or
 *  restore the file. */
export const ERROR_CODE_CONFIG_MALFORMED = "CONFIG_MALFORMED";
/** The Tandem entry is in a file only the user can change (#2764): an
 *  `opencode.jsonc`, which Tandem never writes, an `opencode.json` whose
 *  comments a rewrite would delete, or a Codex `config.toml` spelled in a way
 *  the text edit does not know. The part that needs editing is untouched. */
export const ERROR_CODE_CONFIG_MANUAL_EDIT = "CONFIG_MANUAL_EDIT";
/** As {@link ERROR_CODE_CONFIG_MANUAL_EDIT}, for a removal. Its own code because
 *  the remedy is the opposite: running setup would keep the entry. */
export const ERROR_CODE_CONFIG_MANUAL_REMOVE = "CONFIG_MANUAL_REMOVE";

/** Specific failure codes the wizard can branch on. */
export type ApplyItemErrorCode =
  | typeof ERROR_CODE_TARGET_NOT_DETECTED
  | typeof ERROR_CODE_SECRET_MISSING
  | typeof ERROR_CODE_OTHER_MCP_NOT_APPLICABLE
  | typeof ERROR_CODE_PATH_REJECTED
  | typeof ERROR_CODE_WRITE_FAILED
  | typeof ERROR_CODE_CONFIG_TOO_LARGE
  | typeof ERROR_CODE_CONFIG_MALFORMED
  | typeof ERROR_CODE_CONFIG_MANUAL_EDIT
  | typeof ERROR_CODE_CONFIG_MANUAL_REMOVE
  | typeof ERROR_CODE_OWN_WINDOW_ONLY;

export interface ApplyItemResult {
  id: string;
  status: ApplyItemStatus;
  /** Present when status === "error". */
  code?: ApplyItemErrorCode;
  /** Human-readable detail. Never includes tokens or full file contents. */
  message?: string;
  /** OpenCode and Codex: applied, but the user's own off switch was kept. */
  switchedOff?: true;
  /** OpenCode: whether the plugin that wakes the user's own OpenCode is in place.
   *  "off": the user switched it off. Absent when Tandem did not try (a removal,
   *  or a switched-off entry). */
  wakePlugin?: "installed" | "off" | "failed";
  /** Codex: applied, but the user's settings still make it ask before, or keep
   * it from, replying. */
  repliesHeld?: true;
}

export interface ApplyResponse {
  /** Per-integration outcome, in the order they appeared in the request `ids`. */
  results: ApplyItemResult[];
  /** Fresh nonce for the next apply (rotates on every successful call). */
  nextNonce: string;
  /** What the apply did about Tandem's own Claude (#2197), when a claude-code
   * entry was written — the done screen's initial view. Absent otherwise. */
  tandemClaude?: TandemClaudeAfterSetup;
}

export interface FirstRunNeededResponse {
  /** True iff the wizard should open by itself: `integrations.json` is empty
   * AND no existing Tandem MCP entry is detected, OR the v1.0 walkthrough is
   * owed (`walkthrough`). */
  needed: boolean;
  /** The v1.0 walkthrough is owed (#2198): the wizard opens pre-filled with
   * Keep this setup, and closing it does not suppress it for the version —
   * only Keep or a successful Apply does. Absent from older servers. */
  walkthrough?: boolean;
  /** This server process (#2198): the wizard's "closed it this launch" is
   * keyed on it, so the walkthrough comes back after a restart. Absent from
   * older servers. */
  launchId?: string;
  /** Server `package.json` version — clients key dismissals on this. */
  serverVersion: string;
  /** Required in the body of POST /api/integrations/apply (CSRF mitigation). */
  confirmationNonce: string;
  /** Clients holding a valid Tandem entry an older version wrote (#1610): the
   * client's one-time "Review setup" nudge. Empty until this process's boot
   * sweep has settled, and while the wizard is needed. Absent from older servers. */
  staleEntryClients?: DetectedTarget["kind"][];
  /** The boot sweep has not settled yet, so `staleEntryClients` is not known:
   * the client asks again, a bounded number of times. */
  staleEntryCheckPending?: boolean;
}

/** Body of POST /api/integrations/walkthrough-confirm. Naming the version the
 * walkthrough was shown for binds the confirm to that run. */
export interface WalkthroughConfirmRequest {
  serverVersion: string;
}

// --- Claude CLI install (one-click "Install Claude Code" from the wizard) ----

/** Read-only probe of whether the `claude` CLI binary is present. */
export const API_INTEGRATIONS_CLAUDE_CLI_STATUS = "/api/integrations/claude-cli-status";
/** Mutating: download + execute the official native installer. */
export const API_INTEGRATIONS_INSTALL_CLAUDE_CODE = "/api/integrations/install-claude-code";

/** Returned by POST /api/integrations/install-claude-code while another install is mid-flight. */
export const ERROR_CODE_INSTALL_IN_PROGRESS = "INSTALL_IN_PROGRESS";
/** Returned when the installer exits non-zero or throws. Carries exitCode + stderrTail. */
export const ERROR_CODE_INSTALL_FAILED = "INSTALL_FAILED";
/** Returned when the host OS isn't one the native installer supports. */
export const ERROR_CODE_UNSUPPORTED_PLATFORM = "UNSUPPORTED_PLATFORM";

/**
 * Where the `claude` CLI binary is — independent of any config file.
 *   - `NOT_INSTALLED`: not on PATH and not in the native install location.
 *   - `INSTALLED_ON_PATH`: found on the server process's PATH (ready to use).
 *   - `INSTALLED_NOT_ON_PATH`: present in `~/.local/bin` but not yet on PATH
 *     (the usual immediately-post-install state — user must open a new shell).
 */
export type ClaudeCliPresence = "NOT_INSTALLED" | "INSTALLED_ON_PATH" | "INSTALLED_NOT_ON_PATH";

/**
 * Whether the detected CLI is one Tandem's auto-launcher can actually start.
 *
 * Deliberately an **additive optional field** rather than a fourth
 * `ClaudeCliPresence` member. Presence is compared with `===`/`!==` in `if`
 * chains, never exhaustive switches, so a new member would silently flip the
 * truth value of every "is it basically installed" reduction with nothing
 * type-checking the change — the installer's idempotency guard and the wizard's
 * install-CTA gate both reduce presence that way. As an additive field,
 * absent-or-`true` means today's behavior and only code that opts in changes.
 *
 * **F6 note.** It carries no path, so the enum-only constraint's letter holds.
 * It does disclose install *mechanism* (npm-global shim vs native `.exe`) — a
 * coarse toolchain fingerprint the original F6 reasoning, written about
 * home-directory/username leakage, did not weigh. Recorded here so the next F6
 * audit doesn't have to rediscover the trade.
 */
export interface BareNameLaunchable {
  /**
   * `false` only when the CLI exists solely as a Windows shim (`.cmd`/`.bat`/
   * `.ps1`) that Tandem's launcher cannot spawn. Absent or `true` = the
   * question doesn't apply or the answer is yes.
   */
  bareNameLaunchable?: boolean;
}

/**
 * GET /api/integrations/claude-cli-status response.
 *
 * **Enum only — never the resolved binary path or PATH contents.** This route
 * is read-only and LAN-reachable under `TANDEM_ALLOW_UNAUTHENTICATED_LAN`; a
 * path would leak the home-directory layout / username to the network. The
 * type carries no path field by design (F6).
 */
export interface ClaudeCliStatusResponse extends BareNameLaunchable {
  presence: ClaudeCliPresence;
}

/** POST /api/integrations/install-claude-code success response. */
export interface InstallClaudeCodeResponse extends BareNameLaunchable {
  ok: true;
  /** Presence re-probed after the installer exits — usually `INSTALLED_NOT_ON_PATH`. */
  presence: ClaudeCliPresence;
}

// --- OpenCode CLI status (ADR-060 D4: probe only, manual install UX) ---------

/** Read-only probe of whether the `opencode` CLI binary is present (enum-only, F6). */
export const API_INTEGRATIONS_OPENCODE_CLI_STATUS = "/api/integrations/opencode-cli-status";

export type OpencodeCliPresence = ClaudeCliPresence;

/** The npm packages OpenCode ships as: 2.x first, then 1.x. */
export const OPENCODE_NPM_PACKAGES = ["@opencode/cli", "opencode-ai"] as const;
export type OpencodeNpmPackage = (typeof OPENCODE_NPM_PACKAGES)[number];

/** Finishes an npm install whose install script did not run. npm 12 skips those
 *  scripts unless allowed; older versions ignore the flag that allows it. */
export function opencodeFinishInstallCommand(pkg: OpencodeNpmPackage): string {
  return `npm install -g ${pkg}@latest --ignore-scripts=false --allow-scripts=${pkg}`;
}

/** GET /api/integrations/opencode-cli-status response (enum-only, never includes paths). */
export interface OpencodeCliStatusResponse extends BareNameLaunchable {
  presence: OpencodeCliPresence;
  /** The npm package whose install did not finish, so OpenCode cannot start. */
  unfinishedInstall?: OpencodeNpmPackage;
}
