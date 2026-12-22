/**
 * Read existing Tandem MCP entries from the user's Claude config files.
 *
 * Pre-PR-3 Tandem silently wrote `mcpServers.tandem` (and optionally
 * `mcpServers.tandem-channel`) into `~/.claude.json` / Claude Desktop's
 * config on Tauri startup; the wizard surfaces those entries so the
 * user is never blindsided by an "already configured" state. This
 * reader is non-mutating — `detectTargets` enumerates config paths,
 * we parse out the relevant keys, ADR-038 §2b removal lives elsewhere.
 *
 * Each surfaced entry is validated against the canonical shapes
 * `buildMcpEntries` produces:
 * - HTTP `tandem`: `LoopbackUrl.safeParse(url)` rejects credential URLs and
 *   any hostname other than the literal `127.0.0.1`. Note what it does NOT do,
 *   despite an earlier version of this list saying otherwise: `localhost` and
 *   `[::1]` are REJECTED (deliberately — this guards a planted config entry,
 *   not a UX-entered endpoint), and decimal/hex IP forms are ACCEPTED, because
 *   WHATWG parsing normalizes them to `127.0.0.1` before the check sees them.
 * - stdio `tandem`: EITHER `isValidNodeBinary` command + a single `.js` arg
 *   (the primary shape — an absolute Node running the bundled stdio bridge),
 *   OR the bare `npx` running `-y tandem-editor[@<version>] mcp-stdio`. The
 *   command must be the BARE name: an absolute path whose basename is `npx` is
 *   deliberately never written and is not accepted here (`:153` is the code,
 *   and it has always been bare-only — this list used to claim otherwise).
 * - stdio `tandem-channel`: `isValidNodeBinary` command + `.js` first arg.
 *
 * Invalid entries are still surfaced (so the user sees what's on disk),
 * but with `validationStatus !== "valid"` so the wizard pre-selects
 * `apply: "skip"` instead of trusting them.
 *
 * Error semantics mirror `applyConfig`: ENOENT means the user has never
 * run that Claude variant; malformed JSON means we cannot trust the
 * file (caller decides whether to surface a recovery prompt).
 */

import { readFile, stat } from "node:fs/promises";
import type { CodexPermissions } from "../../shared/integrations/contract.js";
import {
  channelEntryCurrency,
  type EntryClient,
  type EntryCurrency,
  type EntryExpectation,
  tandemEntryCurrency,
} from "../../shared/integrations/entry-currency.js";
import { isValidNodeBinary } from "../../shared/integrations/node-binary-name.js";
import {
  isCanonicalNpxStdioArgs,
  TANDEM_STDIO_NPX_ARGS,
} from "../../shared/integrations/npx-entry-spec.js";
import { readOpencodeTandemEntry } from "../../shared/integrations/opencode-entry.js";
import {
  type DetectedTarget,
  type DetectOptions,
  detectTargets,
  MAX_CONFIG_BYTES,
  type McpEntry,
  TANDEM_MCP_ENDPOINT,
} from "./apply.js";
import { inspectCodexConfig } from "./codex-config.js";
import { currentEntryExpectation } from "./entry-expectation.js";
import { LoopbackUrl } from "./schema.js";

export type ExistingConfigReadStatus = "ok" | "missing" | "malformed" | "error";

/**
 * Entry-validation outcome. `"valid"` means the entry matches one of the
 * canonical shapes `buildMcpEntries` produces and is safe to keep / build
 * an `apply: "create"` decision on. `"invalid-*"` outcomes indicate a
 * possible tamper or hand-edit — the wizard surfaces the entry but pre-
 * sets `apply: "skip"`.
 */
export type EntryValidationStatus =
  | "valid"
  | "invalid-shape"
  | "invalid-url"
  | "invalid-command"
  | "invalid-args";

export interface EntryValidation {
  status: EntryValidationStatus;
  /** Human-readable reason, suitable for surfacing in the wizard's warning UI. */
  reason?: string;
}

export interface ExistingMcpInstall {
  /** Which Claude install we read. */
  target: DetectedTarget;
  /** Status of reading `target.configPath`. */
  status: ExistingConfigReadStatus;
  /** Existing `mcpServers.tandem` entry, if present. */
  tandemEntry?: McpEntry;
  /** Validation result for `tandemEntry` (always present when entry is). */
  tandemValidation?: EntryValidation;
  /** Existing `mcpServers["tandem-channel"]` entry, if present. */
  channelEntry?: McpEntry;
  /** Validation result for `channelEntry` (always present when entry is). */
  channelValidation?: EntryValidation;
  /** Would this build write `tandemEntry` differently (#1610)? Enum-only:
   * computed on the RAW entry (the evaluator reads its env key set), but only
   * the evaluator's freshly built literal result leaves the reader. */
  tandemCurrency?: EntryCurrency;
  /** The same for `channelEntry`. */
  channelCurrency?: EntryCurrency;
  /** OpenCode and Codex: the entry is switched off in the client's settings. */
  tandemDisabled?: true;
  /** The file the user has to edit because Tandem won't. */
  manualEditFile?: "opencode.json" | "opencode.jsonc" | "config.toml";
  /** Codex only, when it has a Tandem entry. */
  codexPermissions?: CodexPermissions;
  /** When `status === "error"`, the underlying error message. */
  errorMessage?: string;
}

/**
 * Canonical `args` for the npx-launched stdio tandem entry (claude-desktop).
 * The middle token is the npm spec: the package name alone, OR pinned to an
 * exact version (`tandem-editor@1.2.3`). `buildMcpEntries` now emits the pinned
 * form (to force `npm exec` past any stale global `tandem-editor`), so the
 * validator must accept both — otherwise it would flag apply.ts's own freshly
 * written entry as `invalid-args`.
 */
// Shape, spec regex and reason-string tuple all come from the shared leaf now —
// the writer, this validator and the boot sweep must agree token-for-token, and
// three local copies is how they stop agreeing. See `npx-entry-spec.ts`.

/** HTTP / OpenCode remote variant: `{ type: "http" | "remote", url: "http://127.0.0.1:..." }`. */
function validateHttpEntry(entry: McpEntry): EntryValidation {
  if (typeof entry.url !== "string" || entry.url.length === 0) {
    return { status: "invalid-shape", reason: "HTTP entry missing url" };
  }
  const parsed = LoopbackUrl.safeParse(entry.url);
  if (!parsed.success) {
    return { status: "invalid-url", reason: `url must be loopback http; got ${entry.url}` };
  }
  return { status: "valid" };
}

/**
 * Validate an existing `tandem` mcpServers entry against the canonical shapes
 * `buildMcpEntries` produces. HTTP entries must be loopback (via the same Zod
 * schema that gates new entries). For stdio, note which branch is canonical —
 * it changed, and reading it the old way would get the wrong one deleted:
 *
 *   - **Node-shaped command + exactly one `.js` arg is the PRIMARY shape**, an
 *     absolute Node running the bundled stdio bridge. It was introduced for
 *     legacy sidecar invocations from older Tauri builds, and `buildMcpEntries`
 *     now emits it deliberately, because a bare command word is resolved
 *     through the MCP client's PATH at spawn time and a GUI-launched client's
 *     PATH routinely contains no Node at all.
 *   - **`npx -y tandem-editor[@<version>] mcp-stdio` is the FALLBACK**, for
 *     hosts where no absolute Node/bridge pair can be built. Bare `npx` only —
 *     an absolute one is never written, because its `#!/usr/bin/env node`
 *     shebang re-introduces the very PATH lookup the absolute form exists to
 *     avoid.
 *
 * The 1-arg limit on the Node branch is load-bearing, not incidental: it is
 * what keeps a `<node> <…>/dist/cli/index.js` entry — which would fall through
 * to `runStart()` and spawn a whole Tandem server onto the MCP wire — from
 * being widened into validity by a later "accept trailing tokens" change.
 */
export function validateTandemEntry(entry: McpEntry): EntryValidation {
  if (entry.type === "http" || entry.type === "remote" || typeof entry.url === "string") {
    return validateHttpEntry(entry);
  }

  // stdio variants: command + args tuple equality
  if (typeof entry.command !== "string" || entry.command.length === 0) {
    return { status: "invalid-shape", reason: "stdio entry missing command" };
  }
  const args = Array.isArray(entry.args) ? entry.args : [];

  // Primary: absolute Node + the bundled stdio bridge. Checked FIRST so the
  // shape `buildMcpEntries` prefers is the one the reader reaches first; the
  // two branches are disjoint (no basename is both `node*` and `npx*`), so the
  // order is for legibility, not correctness.
  if (isValidNodeBinary(entry.command)) {
    if (args.length !== 1 || typeof args[0] !== "string" || !args[0].endsWith(".js")) {
      return {
        status: "invalid-args",
        reason: "node-shaped stdio entry must take exactly one .js arg",
      };
    }
    return { status: "valid" };
  }

  // Fallback: npx -y tandem-editor[@<version>] mcp-stdio.
  //
  // Bare only. An absolute `npx` is deliberately never written — its shebang is
  // `#!/usr/bin/env node`, so naming it by path still resolves `node` through
  // the client's PATH and fails exactly where the bare name does. See
  // `buildStdioTandemEntry`.
  if (entry.command === "npx") {
    if (!isCanonicalNpxStdioArgs(args)) {
      return {
        status: "invalid-args",
        reason: `npx args must be ${JSON.stringify(TANDEM_STDIO_NPX_ARGS)} (the package may be version-pinned as 'tandem-editor@<version>'); got ${JSON.stringify(args)}`,
      };
    }
    return { status: "valid" };
  }

  return {
    status: "invalid-command",
    reason: `command must be a Node-shaped binary or 'npx'; got '${entry.command}'`,
  };
}

/**
 * Validate an existing `tandem-channel` mcpServers entry. The shim is
 * always Node-shaped + single `.js` arg. HTTP isn't a valid channel
 * transport — the channel sidecar speaks JSON-RPC over stdio.
 */
export function validateChannelEntry(entry: McpEntry): EntryValidation {
  if (typeof entry.command !== "string" || entry.command.length === 0) {
    return { status: "invalid-shape", reason: "channel entry missing command" };
  }
  if (!isValidNodeBinary(entry.command)) {
    return {
      status: "invalid-command",
      reason: `tandem-channel command must be Node-shaped; got '${entry.command}'`,
    };
  }
  const args = Array.isArray(entry.args) ? entry.args : [];
  if (args.length !== 1 || typeof args[0] !== "string" || !args[0].endsWith(".js")) {
    return {
      status: "invalid-args",
      reason: "tandem-channel must take exactly one .js arg",
    };
  }
  return { status: "valid" };
}

interface ClaudeConfigShape {
  mcpServers?: Record<string, unknown>;
}

/**
 * Read all detected Claude installs and surface any existing Tandem MCP
 * entries. Detection respects `DetectOptions` (test overrides for HOME /
 * LOCALAPPDATA; `force` includes targets even when their config file
 * doesn't exist yet — useful for surfacing "would write here" intent
 * during wizard dry-runs).
 */
export async function readExistingTandemEntries(
  opts: DetectOptions & { expectation?: EntryExpectation } = {},
): Promise<ExistingMcpInstall[]> {
  const targets = detectTargets(opts);
  // Once per call: it never probes (see `currentEntryExpectation`). The currency
  // fields only ever add (#1610): if what this build writes cannot be worked
  // out they are left absent, never turned into a failed read.
  let exp: EntryExpectation | null = opts.expectation ?? null;
  try {
    exp ??= currentEntryExpectation();
  } catch {
    exp = null;
  }
  return Promise.all(targets.map((t) => readOneTarget(t, exp)));
}

function readOpencodeTarget(target: DetectedTarget): ExistingMcpInstall {
  const res = readOpencodeTandemEntry(target.configPath);
  return {
    target,
    status: res.status,
    ...(res.tandemEntry
      ? { tandemEntry: res.tandemEntry, tandemValidation: validateTandemEntry(res.tandemEntry) }
      : {}),
    ...(res.disabled ? { tandemDisabled: true as const } : {}),
    ...(res.manualEditFile ? { manualEditFile: res.manualEditFile } : {}),
    ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
  };
}

const CODEX_READ_ERRORS = {
  "unsafe-path": "Codex's config.toml is on a network path",
  unreadable: "Codex's config.toml could not be read",
  "too-large": "Codex's config.toml is too large for Tandem to read",
} as const;

/** Fixed words only: the file can hold another server's key. */
function readCodexTarget(target: DetectedTarget): ExistingMcpInstall {
  const { file, entry, manual } = inspectCodexConfig(target.configPath, TANDEM_MCP_ENDPOINT);
  const byHand = manual ? { manualEditFile: "config.toml" as const } : {};
  if (file.state === "bad") {
    if (file.why === "linked") return { target, status: "ok", ...byHand };
    if (file.why === "malformed") return { target, status: "malformed" };
    return { target, status: "error", errorMessage: CODEX_READ_ERRORS[file.why] };
  }
  if (file.state === "missing") return { target, status: "missing", ...byHand };
  if (entry === undefined) return { target, status: "ok", ...byHand };
  const tandemEntry: McpEntry = entry.transport === "http" ? { type: "http", url: entry.url } : {};
  return {
    target,
    status: "ok",
    tandemEntry,
    tandemValidation: validateTandemEntry(tandemEntry),
    ...(entry.disabled ? { tandemDisabled: true as const } : {}),
    codexPermissions: {
      asksBefore: entry.asksBefore,
      hidden: entry.hidden,
      editsWithoutAsking: entry.editsWithoutAsking,
    },
    ...byHand,
  };
}

async function readOneTarget(
  target: DetectedTarget,
  exp: EntryExpectation | null,
): Promise<ExistingMcpInstall> {
  if (target.kind === "opencode") return readOpencodeTarget(target);
  if (target.kind === "codex") return readCodexTarget(target);
  // Size cap BEFORE the read (#1823 item 5). This runs request-driven from
  // `GET /api/integrations/existing` and parses SYNCHRONOUSLY, so a
  // multi-megabyte `~/.claude.json` — the routinely-large population #1801
  // exists for — would block the event loop inside `JSON.parse`. The same file
  // is already refused over the same cap on the write side (`applyConfig`), so
  // this reuses `MAX_CONFIG_BYTES` rather than inventing a second number.
  //
  // The stat's OWN failure deliberately falls through to the read below: a
  // non-existent config is a normal outcome under `force`, and the read's catch
  // is what already answers `"missing"` for it. Reusing `status: "error"`
  // rather than adding an `"oversize"` member is deliberate too — the enum is
  // rendered by the wizard client, so a new member is a second surface.
  try {
    const { size } = await stat(target.configPath);
    if (size > MAX_CONFIG_BYTES) {
      return {
        target,
        status: "error",
        errorMessage: `${target.configPath} is ${size} bytes; refusing to read (cap: ${MAX_CONFIG_BYTES}).`,
      };
    }
  } catch {
    // Fall through — the read below produces the real status.
  }

  let raw: string;
  try {
    raw = await readFile(target.configPath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { target, status: "missing" };
    }
    return {
      target,
      status: "error",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  // Strip a UTF-8 BOM before parsing (#1823 item 5). `JSON.parse` throws on
  // one, so a BOM'd but perfectly valid `~/.claude.json` was reported
  // `"malformed"` and the wizard told the user their file was broken — while
  // `applyConfig` and `readConfigForMutation` both strip U+FEFF and rewrite the
  // very same file happily. The reader disagreeing with the writer about
  // whether a file is readable is the whole defect.
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);

  let parsed: ClaudeConfigShape;
  try {
    parsed = JSON.parse(raw) as ClaudeConfigShape;
  } catch {
    return { target, status: "malformed" };
  }

  const mcp = parsed.mcpServers;
  if (!mcp || typeof mcp !== "object") {
    return { target, status: "ok" };
  }

  return { target, status: "ok", ...readClaudeEntries(target.kind, mcp, exp) };
}

/** Both Tandem entries of a Claude config, validated and compared. */
function readClaudeEntries(
  kind: EntryClient,
  mcp: Record<string, unknown>,
  exp: EntryExpectation | null,
): Omit<ExistingMcpInstall, "target" | "status"> {
  const tandemEntry = extractEntry(mcp, "tandem");
  const channelEntry = extractEntry(mcp, "tandem-channel");
  return {
    tandemEntry,
    tandemValidation: tandemEntry ? validateTandemEntry(tandemEntry) : undefined,
    tandemCurrency: tandemEntry && exp ? tandemEntryCurrency(kind, mcp.tandem, exp) : undefined,
    channelEntry,
    channelValidation: channelEntry ? validateChannelEntry(channelEntry) : undefined,
    channelCurrency: channelEntry ? channelEntryCurrency(mcp["tandem-channel"]) : undefined,
  };
}

function extractEntry(mcp: Record<string, unknown>, name: string): McpEntry | undefined {
  const raw = mcp[name];
  if (!raw || typeof raw !== "object") return undefined;
  // Strip env/headers from the wire surface. `GET /api/integrations/existing`
  // is intentionally accessible under TANDEM_ALLOW_UNAUTHENTICATED_LAN=1
  // (read-only routes are exempt from the loopback gate), but the full
  // entry would leak Tandem's own bearer token (mcpServers.tandem.headers
  // .Authorization after rotate-token) and third-party API keys (env vars
  // attached to other MCP servers' entries). Validation runs on this
  // scrubbed shape because validateTandemEntry / validateChannelEntry only
  // read command, args, url — never env/headers.
  //
  // The object-shape guard rejects primitives and null, but does not validate
  // the McpEntry field types (e.g. a `command: null` would pass through). PR
  // 3c's wizard consumer MUST re-validate shape before trusting any field —
  // the cast here is "yes, this is something we extracted from mcpServers,"
  // not "this is a valid McpEntry."
  //
  // This is a SECRETS filter, not a PATH filter. `command` and `args` survive
  // and are absolute (apply.ts writes the node binary and dist/channel/index.js
  // that way), so the HTTP layer must basename them for non-loopback callers —
  // `scrubExistingInstalls` in integrations/api-routes.ts does that (#1294).
  // Do not read this strip as "the entry is safe to serialize."
  const { env: _env, headers: _headers, ...safe } = raw as Record<string, unknown>;
  return safe as McpEntry;
}

/**
 * True iff any detected target already has a `tandem` MCP entry. The
 * wizard uses this to decide whether to show the "Tandem is already
 * configured" branch of the migration UX (ADR-038 §2b migration UX gap,
 * recorded under the #477 deferred milestones in `docs/roadmap-history.md`).
 */
export function hasExistingTandemEntry(installs: ExistingMcpInstall[]): boolean {
  return installs.some((i) => i.tandemEntry !== undefined);
}
