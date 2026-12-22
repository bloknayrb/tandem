import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "crypto";
import type { Server } from "http";
import { createRequire } from "module";

import { API_HEALTH } from "../../shared/api-paths.js";
import {
  CLAUDE_SESSION_HEADER,
  normalizeSessionId,
  TANDEM_CLIENT_ID_HEADER,
} from "../../shared/cli-runtime.js";
import {
  DEFAULT_BIND_HOST,
  DEFAULT_WS_PORT,
  LAN_BIND_ENABLED,
  TANDEM_PURCHASE_URL,
  TAURI_HOSTNAME,
} from "../../shared/constants.js";
import type { BoundTransport, BoundTransportKind } from "../../shared/launcher/contract.js";
import { AI_REFUSAL_RECONNECT_HINT, LICENSE_REQUIRED_RPC_CODE } from "../../shared/license-copy.js";
import { type LocalModelState, MODELS_DEV_ORIGIN_ENV } from "../../shared/models/contract.js";
import { OWNER_HANDLE_HEADER } from "../../shared/owner-handle.js";
import { createAuthMiddleware, isLoopback } from "../auth/middleware.js";
import { getTokenFilePath, tokenFileIsAuthoritative } from "../auth/token-store.js";
import { isNonLoopback } from "../bind-check.js";
import { registerCodexWakeRoutes } from "../codex-wake/api-routes.js";
import { noteCodexRequest, stopCodexWakes } from "../codex-wake/index.js";
import { isUserCodex } from "../codex-wake/session.js";
import { deliveryRoundsKeyed, getDeliveryState } from "../events/delivery-state.js";
import { getPushConsumerLiveness } from "../events/push-liveness.js";
import { getSubscriberCount } from "../events/queue.js";
import { attachWakeSocket } from "../events/wake-socket.js";
import { registerIntegrationsRoutes } from "../integrations/api-routes.js";
import { readExistingTandemEntries } from "../integrations/existing-config.js";
import { createKeychain, KEYCHAIN_SERVICE_MODELS } from "../integrations/keychain.js";
import { createIntegrationsStore } from "../integrations/storage.js";
import { isWalkthroughPending, markWalkthroughConfirmed } from "../integrations/walkthrough.js";
import { type AiRefusal, aiRefusal, sendAiRefusal } from "../license/ai-refusal.js";
import { registerModelsRoutes } from "../models/api-routes.js";
import { devAllowanceBuild } from "../models/dev-allowance-build.js";
import {
  type BoundAddress,
  createOwnWindowPolicy,
  ownWindowGates,
  resolveModelsDevOrigin,
} from "../models/own-window.js";
import { ownershipEnabled } from "../ownership-flag.js";
import { isTauriSidecar, resolveAppDataDir, SESSION_DIR } from "../platform.js";
import { resolveWelcomeSamplePath } from "../sample-path.js";
import { runWithMcpContext } from "../sessions/context.js";
import { sessionIdForLog } from "../sessions/log-id.js";
import {
  type BindCandidate,
  confirmBind,
  isSpawnLive,
  judgeBind,
  noteBoundTransportRemoved,
  shouldLogUnboundHandle,
} from "../sessions/owner-handle-bind.js";
import {
  noteTransportChanged,
  noteTransportRegistered,
  ownSpawnRoutingActive,
  resolveTransportRecord,
  setTransportView,
} from "../sessions/ownership.js";
import { isShuttingDown } from "../shutdown-state.js";
import { registerAnnotationTools } from "./annotations.js";
import { createApiBodyPreParser, sdkHostValidationFor } from "./api-body-preparse.js";
import {
  apiMiddleware,
  createApiMiddleware,
  enforceLoopbackMutation,
  registerApiRoutes,
} from "./api-routes.js";
import { registerAwarenessTools } from "./awareness.js";
import { registerChannelRoutes } from "./channel-routes.js";
import { mountClient } from "./client-static.js";
import { type DiagnosticsToolDeps, registerDiagnosticsTools } from "./diagnostics.js";
import { registerDocumentTools } from "./document.js";
import { getGenerationId } from "./document-service.js";
import { registerApplyTools } from "./docx-apply.js";
import { registerNavigationTools } from "./navigation.js";
import { clearAllClaudePresence } from "./presence-expiry.js";
import type { DiagnosticsHandlerDeps } from "./routes/diagnostics.js";
import { makeHealthHandler } from "./routes/health.js";
import { installSchemaDialectStrip } from "./schema-dialect.js";
import {
  countDistinctClients,
  createMcpSessionRegistry,
  hasLiveEntryFor,
  hasLiveEntryOtherThan,
  isLiveEntry,
  type McpSessionEntry,
  type McpSessionRegistry,
  readClientName,
} from "./transport-registry.js";

// Injected by tsup at build time; absent in tsx dev and vitest, where createRequire
// reads ../../package.json. Tauri's only package.json is the dist/ module marker — define only.
declare const __APP_VERSION__: string;
const esmRequire = createRequire(import.meta.url);
function _readVersionFromDisk(): string {
  for (const rel of ["../../package.json", "../../../package.json"]) {
    try {
      return (esmRequire(rel) as { version: string }).version;
    } catch {
      // try next candidate
    }
  }
  console.error("[Tandem] Could not read version from package.json (all candidates failed)");
  return "0.0.0-unknown";
}
export const APP_VERSION: string =
  typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : _readVersionFromDisk();

// __MCP_SDK_VERSION__ is injected by tsup at build time (see tsup.config.ts).
// In test environments (Vitest runs .ts directly, no tsup), the global is absent.
// The typeof guard avoids a ReferenceError in tests.
declare const __MCP_SDK_VERSION__: string;
const MCP_SDK_VERSION: string =
  typeof __MCP_SDK_VERSION__ !== "undefined" ? __MCP_SDK_VERSION__ : "0.0.0-unknown";

const __dirname = dirname(fileURLToPath(import.meta.url));
// dist/server/ → dist/client/ (tsup bundles server into dist/server/index.js)
const CLIENT_DIST = join(__dirname, "../client");

// Resolve a file relative to the repo/package root. Checks direct __dirname-relative
// paths first so the function works reliably in the packaged Tauri sidecar layout,
// where package.json does NOT exist alongside the bundle (breaking the walk-based anchor).
//
// Layout reference:
//   dev:        src/server/mcp/  →  ../../<file>  (repo root)
//   bundled:    dist/server/     →  ../../<file>  (repo root)
//   Tauri pkg:  resource_dir/dist/server/  →  ../../<file>  (resource_dir root)
//               Files must be present in resource_dir via tauri.conf.json resources.
//
// Falls back to a package.json-anchored walk for unusual layouts.
export function findRepoFile(startDir: string, relPath: string): string | undefined {
  // Fast direct probes (covers all three layouts above)
  for (const prefix of ["../..", ".."]) {
    const candidate = join(startDir, prefix, relPath);
    if (existsSync(candidate)) return candidate;
  }
  // Fallback: walk up looking for package.json + file co-located at relPath
  // (covers unusual / monorepo layouts). Capped at 5 levels.
  let dir = startDir;
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, relPath);
    if (existsSync(candidate) && existsSync(join(dir, "package.json"))) {
      return candidate;
    }
    const parent = join(dir, "..");
    if (parent === dir) break; // filesystem root
    dir = parent;
  }
  return undefined;
}

/** @deprecated Use findRepoFile(startDir, "CHANGELOG.md") instead. Kept for test compatibility. */
export function findChangelogPath(startDir: string): string | undefined {
  return findRepoFile(startDir, "CHANGELOG.md");
}
/**
 * Directories holding Tandem's own auto-opened documents, for the #1282 drift
 * preview's exclusion list. Canonicalized with the JS realpath, which resolves
 * a junction but KEEPS a Windows 8.3 short name — so an entry here can be a
 * short spelling of a folder the candidate names by its long one. The consumer
 * (`previewCwdDrift`) therefore compares the native form of both sides rather
 * than these strings as they stand (#2400); do not rely on this list being in
 * any one spelling.
 *
 * Warns when it resolves to nothing. Three `undefined`-tolerant seams sit
 * between `findRepoFile` and the consumer (`string | undefined` constants, an
 * optional dep, a `?? []` default), and the failure they would let through is
 * user-visible and specific: `welcome.md` opens on first run and `CHANGELOG.md`
 * after every upgrade, both from inside the app bundle, which on Windows lives
 * under `%LOCALAPPDATA%` — i.e. inside home, passing every other check. So a
 * silently empty list means every desktop user's first run opens with a
 * suggestion to move Claude into Tandem's install directory.
 *
 * **Two sample directories, not one, and the second is the one that matters.**
 * `BUNDLED_WELCOME_PATH` (`findRepoFile`) lands in the *resource* dir. But the
 * welcome document opened on first run and by Replay tutorial is
 * `resolveWelcomeSamplePath()` (`../sample-path.ts`), and the Tauri shell sets
 * `TANDEM_DATA_DIR` to the app-data dir and copies `sample/*` into it. So on a
 * packaged desktop first run the open document is the app-data copy,
 * in a directory this list did not contain — and that path is inside home on all
 * three platforms (`%APPDATA%`, `~/Library/Application Support`, `~/.local/share`),
 * so it passes the home-confinement check, differs from the launcher's default
 * `$HOME`, and misses the exact-match exclusion. The result was the amber pill on
 * every desktop first run, offering to permanently repoint the launcher at
 * Tandem's own sample folder — the precise failure this exclusion exists to stop.
 *
 * Invisible in dev and in every test: `TANDEM_DATA_DIR` is unset there, which
 * collapses the two into the package-root `sample/`. The opened sample dir comes
 * from that resolver, not a restated join, so list and document cannot drift.
 */
export function resolveBundledDocDirs(): string[] {
  const dirs = [
    CHANGELOG_PATH === undefined ? undefined : dirname(CHANGELOG_PATH),
    BUNDLED_WELCOME_PATH === undefined ? undefined : dirname(BUNDLED_WELCOME_PATH),
    process.env.TANDEM_DATA_DIR?.trim() ? dirname(resolveWelcomeSamplePath()) : undefined,
  ]
    .filter((p): p is string => p !== undefined)
    .map((dir) => {
      try {
        return realpathSync(dir);
      } catch {
        return dir;
      }
    });
  if (dirs.length === 0) {
    console.error(
      "[Tandem] Could not locate CHANGELOG.md or sample/welcome.md — the working-folder " +
        "nudge may suggest restarting Claude inside Tandem's own install directory.",
    );
  }
  return dirs;
}

const CHANGELOG_PATH: string | undefined = findRepoFile(__dirname, "CHANGELOG.md");
const WORKFLOWS_PATH: string | undefined = findRepoFile(__dirname, "docs/workflows.md");
// The bundled (resource-dir) copy, ONLY for `resolveBundledDocDirs`' exclusion list. Never opened:
// Replay tutorial and the first-run auto-open use `resolveWelcomeSamplePath()` (#2605).
const BUNDLED_WELCOME_PATH: string | undefined = findRepoFile(__dirname, "sample/welcome.md");
const LICENSE_PATH: string | undefined = findLicensePath(__dirname);

/**
 * The licence text this copy ships with. The desktop bundle carries it as
 * `LICENSE.txt` (tauri.conf.json `bundle.resources`), because `/api/open`
 * refuses an extensionless file; a dev checkout and the npm package carry the
 * repository's bare `LICENSE`. The `.txt` name is tried first so the bundle
 * resolves to the copy Settings can open. A bare `LICENSE` is still reported
 * (the About tab shows its path) but the client offers no open action for it.
 *
 * `LICENSE.txt` gets only the one direct probe, never `findRepoFile`'s ancestor
 * walk: the bundle is the one layout that has it, always at `../..`, and the
 * walk accepts any ancestor holding `package.json` beside the file. For an npm
 * install inside a project that walk would reach the project root, so a
 * project's own `LICENSE.txt` would beat this package's `LICENSE` and be shown
 * (and opened) as Tandem's.
 */
export function findLicensePath(startDir: string): string | undefined {
  const bundled = join(startDir, "../..", "LICENSE.txt");
  if (existsSync(bundled)) return bundled;
  return findRepoFile(startDir, "LICENSE");
}

// One McpServer per live transport session, keyed by Mcp-Session-Id (#438
// §3.2). The SDK's Protocol.connect() throws if a server already has a
// transport, so servers cannot be shared across sessions — see
// transport-registry.ts for why this is "Shape 2" and not a singleton.
//
// Module-level because the exported closeMcpSession/getMcpClientCount are
// called from index.ts and the /health route. Null in stdio mode, which has no
// registry. `idleReaper` is held alongside so closeMcpSession can undo
// everything startMcpServerHttp set up — an interval nobody can clear outlives
// every server it was created for.
let sessions: McpSessionRegistry<McpServer, StreamableHTTPServerTransport> | null = null;
let idleReaper: ReturnType<typeof setInterval> | null = null;

/**
 * Server instructions, surfaced into the session's context at startup.
 *
 * ## Why this field, for this problem
 *
 * PR #1393 measured natural first-use dispatch of the `tandem` skill at 3 of 6 sessions, so the
 * arming instruction that lives in `SKILL.md` was never read in half of them. The traces say why:
 * every declining session called `ToolSearch` *before* `tandem_status`. With tool search on (the
 * default) only tool NAMES and server instructions load upfront — so at the moment the behaviour
 * was decided, the model had Tandem's tool names and an empty instructions string. Nothing about
 * wake monitoring was in context at all. This field is the documented mechanism for that gap
 * ("help Claude understand when to search for your tools, similar to how skills work"), and unlike
 * a skill it needs no discovery step and no judgment about whether guidance is worth loading.
 *
 * ADR-049 recorded this field's behaviour as UNVERIFIED because nothing sent one. Verified
 * 2026-08-11: a live session's context carries an "MCP Server Instructions" section rendering the
 * attached servers' strings verbatim. The channel shim already ships one (`src/channel/instructions.ts`).
 *
 * ## Constraints, each load-bearing
 *
 * - **Truncated at 2KB**, so the authority-of-checkInbox line comes first. That is Claude Code
 *   2.1.84–2.1.295; from 2.1.296 server instructions are capped at 4KB, but 2KB stays the budget
 *   for the older clients still installed (#2287). Tool descriptions share the same cap;
 *   `tests/server/mcp-tool-description-length.test.ts` holds every one of them, this string and the
 *   channel shim's to it.
 * - **No arm command.** `wake-advisory.ts` refuses to emit one so Tandem output never teaches Claude
 *   that its responses carry commands to run — an imported Word comment could imitate that. A second
 *   emitter would re-open the pattern even though this text is metadata rather than tool content.
 * - **The launcher carve-out is not optional.** `SKILL.md` says do not arm if Tandem launched you: a
 *   launcher-spawned session is already woken on its stdin (#1266) and a second watch double-wakes
 *   every event. That caveat otherwise lives only in the skill body, which is read *second* and only
 *   if the skill is invoked — while these instructions arrive before any skill decision. An
 *   unconditional "arm one" here would regress the population that already works.
 * - **No coverage claim.** The server cannot know whether THIS session is armed; the subscriber count
 *   is stale by construction since #1354. So this is a standing instruction with an at-most-once
 *   bound, never "you are not covered" — that judgement belongs to `wake-advisory.ts`, which fires
 *   only on the one sound negative (nothing attached at all).
 * - **Re-arm is event-triggered, never a standing obligation (#2128).** Since Claude Code 2.1.271 every
 *   Monitor watch has a deadline, and the host says so when one expires. This text survives
 *   compaction while SKILL.md's "cannot see the start, do not arm" guard may not be in context, so
 *   a phrasing like "keep one armed" would ask a compacted session to maintain state it can no
 *   longer see, and it would arm again. Re-arming is therefore tied to two events the session can
 *   see: the client's own expiry notice, and the user asking. Neither depends on remembering
 *   whether a watch is live; a double from the user-request path shows up as doubled wakes, and
 *   the stand-down removes it.
 * - **Client-agnostic.** A non-Claude MCP client gets no `SKILL.md`, so this must not require a
 *   Claude-Code-specific tool by name — hence "if your client can hold a watch".
 */
export const SERVER_INSTRUCTIONS = [
  "Tandem is a collaborative document editor — the user edits the same document alongside you.",
  "Always treat tandem_checkInbox as the authority on user activity, and poll it every few tool calls.",
  "Nothing polls between your turns: if your client can hold a watch, arm one on the wakeUrl that",
  "tandem_open, tandem_scratchpad and a read-mode tandem_status (no text argument) return — the first",
  "one you see is the one to use, and a later response carrying it is not a second invitation.",
  "Arm at most once per session on your own and keep at most one watch live; re-arm only when your",
  "client ends that watch at a deadline and says so, or when the user asks you to watch. If every",
  "wake ever arrives twice, stop one watch. Skip arming entirely if Tandem launched this session — it is",
  "already woken on its input, and a second watch double-wakes every event.",
  "In solo mode, hold annotations rather than surfacing them.",
  // The flip (#2358, ADR-054's flip amendment; ownership design §14): a
  // refusal carries its own remedy, and an open takes a document from the
  // session answering it.
  "When a call is refused because another session answers that document or message, do what the",
  "refusal says; open a document another session holds only when the user asked you to work on it.",
].join(" ");

/** Create an McpServer with all tool groups registered (no transport). */
export function createMcpServer(diagnostics: DiagnosticsToolDeps = {}): McpServer {
  const server = new McpServer(
    {
      name: "tandem",
      version: APP_VERSION,
    },
    { instructions: SERVER_INSTRUCTIONS },
  );

  registerDocumentTools(server);
  registerAnnotationTools(server);
  registerNavigationTools(server);
  registerAwarenessTools(server);
  registerApplyTools(server);
  registerDiagnosticsTools(server, diagnostics);

  // AFTER registration: the SDK installs its tools/list handler lazily on the
  // first registerTool, and this wraps that handler (#1564). The return value
  // is deliberately not acted on — it logs on drift, and the gate that actually
  // catches drift is `tests/server/mcp-schema-dialect.test.ts` in CI.
  installSchemaDialectStrip(server);

  return server;
}

/** Extract the JSON-RPC `id` from a request body (single message only, not batches). */
export function jsonrpcId(body: unknown): unknown {
  return body && typeof body === "object" && !Array.isArray(body) && "id" in body
    ? (body as Record<string, unknown>).id
    : null;
}

/** Read the SDK's session id from a request. Header names are lower-cased by Node. */
function readMcpSessionHeader(req: import("express").Request): string | undefined {
  const raw = req.headers["mcp-session-id"];
  return typeof raw === "string" ? raw : undefined;
}

/**
 * Read the calling Claude Code session id, if the transport carries one.
 *
 * Only the stdio-bridge config path does: it runs as a Claude Code subprocess,
 * so `CLAUDE_CODE_SESSION_ID` is in its environment and `mcp-stdio.ts` forwards
 * it. A direct-HTTP `.mcp.json` entry has no subprocess and only static headers,
 * so this returns undefined there — callers must degrade, not assume.
 *
 * The value is re-validated rather than trusted: it arrives over HTTP and only
 * the *sending* side (`resolveClaudeSessionId`) applied the guards. Anything
 * oversized or non-printable is dropped rather than stored as a map key.
 */
function readClaudeSessionHeader(req: import("express").Request): string | undefined {
  return normalizeSessionId(req.headers[CLAUDE_SESSION_HEADER.toLowerCase()]);
}

/**
 * Read the stdio bridge's per-process client id (#2358, ADR-054), through the
 * same header-injection guard as the Claude session id. The bridge sends it
 * unconditionally; only an ownership-on server reads it, and it selects an
 * owner record — it proves nothing (ownership design §11.1). Never logged.
 */
function readTandemClientIdHeader(req: import("express").Request): string | undefined {
  return normalizeSessionId(req.headers[TANDEM_CLIENT_ID_HEADER.toLowerCase()]);
}

/**
 * Read the owner handle header (#2358 PR 3a, R3). The raw value: its shape is
 * checked by `judgeBind` before any comparison. Read only while ownership is
 * on; never logged, never stored on a transport.
 */
function readOwnerHandleHeader(req: import("express").Request): string | undefined {
  const raw = req.headers[OWNER_HANDLE_HEADER.toLowerCase()];
  // An empty header is no handle: it neither binds nor counts as "carried a
  // handle" for Ruling D7's log line.
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

/** What an `initialize` carried that decides its owner record. */
interface TransportIdentity {
  claudeSessionId: string | undefined;
  clientId: string | undefined;
  clientName: string | undefined;
  userCodex: boolean;
  /**
   * PR 3a: whether the `initialize` carried an owner handle header (read only
   * while ownership is on), and the bind candidate judged from it in the POST
   * handler before `openSession`, so the raw handle is never captured by the
   * transport's callback (R3.5). Decides the bind fact, never the record.
   */
  ownerHandle?: { candidate: BindCandidate | null };
}

/** Send a JSON-RPC error response. */
function sendJsonRpcError(
  res: import("express").Response,
  status: number,
  code: number,
  message: string,
  id: unknown = null,
): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id });
}

/** The JSON-RPC `error` object for a licence refusal (#1521). */
export function licenseRefusalRpcError(refusal: AiRefusal): {
  code: number;
  message: string;
  data: { error: string; kind: AiRefusal["kind"]; purchaseUrl?: string };
} {
  return {
    code: LICENSE_REQUIRED_RPC_CODE,
    message: refusal.message,
    data: {
      error: refusal.error,
      kind: refusal.kind,
      // Never on `unverifiable`: that reader most likely already paid.
      ...(refusal.kind === "unlicensed" ? { purchaseUrl: TANDEM_PURCHASE_URL } : {}),
    },
  };
}

/**
 * The JSON-RPC body answering a refused `POST /mcp`, or `null` when the body
 * holds no request at all (only notifications or client responses). The caller
 * answers that case 202 and drops it: an error with `id: null` would surface in
 * the host as a response to an unknown id.
 *
 * A batch answers with an array, one error per request element, each carrying
 * that element's own id — `jsonrpcId` returns `null` for an array, which is why
 * this does not use it.
 */
export function licenseRefusalRpcBody(body: unknown, refusal: AiRefusal): unknown {
  const error = licenseRefusalRpcError(refusal);
  // Hand-rolled, not the SDK's `isJSONRPCRequest`: that is a strict schema
  // parse, so a request with malformed params would read as "not a request"
  // and be dropped — and a malformed request must still hear the refusal.
  const isRequest = (m: unknown): m is { id: unknown; method: unknown } =>
    m !== null &&
    typeof m === "object" &&
    "method" in m &&
    "id" in m &&
    (m as { id: unknown }).id !== undefined;
  // Only a refused `initialize` carries the reconnect hint: the host marks the
  // server failed and will not handshake again by itself.
  const answer = (m: { id: unknown; method: unknown }) => ({
    jsonrpc: "2.0",
    error:
      m.method === "initialize"
        ? { ...error, message: `${error.message} ${AI_REFUSAL_RECONNECT_HINT}` }
        : error,
    id: m.id,
  });
  if (Array.isArray(body)) {
    const answers = body.filter(isRequest).map(answer);
    return answers.length > 0 ? answers : null;
  }
  return isRequest(body) ? answer(body) : null;
}

/**
 * How a body-parse failure is reported, keyed by `err.type` from body-parser.
 * `default` also covers the rejected promises Express 5 forwards here from the
 * three `async` /mcp handlers — see the note below on discriminating on
 * `err.type` rather than on the path.
 */
const BODY_ERROR_KINDS: Record<string, { rpcCode: number; apiError: string; message: string }> = {
  "entity.too.large": {
    rpcCode: -32600,
    apiError: "PAYLOAD_TOO_LARGE",
    message: "Request body exceeds this endpoint's size limit.",
  },
  "entity.parse.failed": {
    rpcCode: -32700,
    apiError: "BAD_REQUEST",
    message: "Request body is not valid JSON.",
  },
  default: {
    rpcCode: -32603,
    apiError: "INTERNAL_ERROR",
    message: "Request could not be processed.",
  },
};

/**
 * Is this request one the JSON-RPC envelope belongs on?
 *
 * `req.path === "/mcp"` is NOT the same question. Express 5 routes with
 * `strict: false` and `caseSensitive: false` by default, so `POST /mcp/` and
 * `POST /MCP` both reach `mcpApp.post("/mcp", …)` and answer normally — but an
 * exact string compare misses them, and a client configured with a trailing
 * slash (`http://127.0.0.1:3479/mcp/`) would get the `/api` envelope for a
 * parse or size failure. `src/cli/mcp-stdio.ts` classifies on `error.code`,
 * finds none in that shape, and surfaces an opaque transport error instead of
 * the intended -32600/-32700. `api-routes.ts`'s `normalizeApiPath` already
 * strips the trailing slash and lowercases for exactly this Express-5
 * behaviour; this is the same normalization.
 */
function isMcpPath(path: string): boolean {
  return path.replace(/\/+$/, "").toLowerCase() === "/mcp";
}

/**
 * JSON error handler (#1822 item 3).
 *
 * `createMcpExpressApp` installs a bare `express.json()` (100 kB) at the SDK
 * sub-app root, and `app.use(mcpApp)` mounts that sub-app at the ROOT, above
 * `registerApiRoutes` — so this parser sees every `/api` body not listed in
 * `ROUTE_OWNED_BODY_PARSERS` (#1981) too. Without a handler its
 * `PayloadTooLargeError` fell through to Express's `finalhandler`,
 * which serves an HTML page with `err.stack` in a `<pre>` whenever
 * `NODE_ENV !== "production"`. Measured before this landed: a 200 kB
 * `application/json` POST to `/mcp` returned `413 text/html` carrying
 * `PayloadTooLargeError` plus absolute `node_modules/raw-body/index.js:163`
 * frames — the operator's username and install path. `POST /api/channel-error`
 * returned the same page, and that route is a `NON_LOOPBACK_ALLOWED` carve-out,
 * so under a Cowork bind it crossed the LAN.
 *
 * **Registered TWICE, on `mcpApp` and again on the outer `app`, and both are
 * load-bearing.** An error raised inside a mounted sub-app is offered to that
 * sub-app's error handlers first, and the parser that raises the body errors IS
 * the sub-app's — so the `mcpApp` copy is what answers those. But Express 5
 * forwards a rejected promise from ANY `async` route handler to `next(err)`,
 * and `registerApiRoutes` / `registerModelsRoutes` / `registerIntegrationsRoutes`
 * attach many async handlers to the OUTER app, past every `mcpApp` handler.
 * Reproduced at the same reachability as the 413 this closes: `GET
 * /api/models/secrets/%zz` raises a `URIError` in the outer app's own router
 * param decode and used to answer `400 text/html` carrying
 * `node_modules/router/lib/layer.js` frames. The outer copy is registered
 * after the last registrar, so it closes the CLASS rather than one trigger of
 * it. It is also what answers a parse error from the pre-parse router (#1981):
 * that router sits on the outer app, so its 400/413 skips `mcpApp` (a
 * non-error layer) and lands here.
 *
 * **Classification discriminates on `err.type`, never on the path** — the path
 * picks only the response envelope. All three `/mcp` handlers are `async` (each
 * awaits `dispatchToSession` → `transport.handleRequest`), so a genuine
 * transport or session failure lands here too, and a path-only branch would
 * report it to Claude Code as a size-limit error.
 *
 * No `err.message`, no `err.stack`, no path in any branch.
 */
function bodyErrorHandler(
  err: Error & { status?: unknown; type?: unknown },
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  const type = typeof err?.type === "string" ? err.type : "";
  const status = typeof err?.status === "number" ? err.status : 500;
  // Classify once; the path then picks only the ENVELOPE. Splitting the
  // classification across the two arms is what lets them drift apart.
  const { rpcCode, apiError, message } = BODY_ERROR_KINDS[type] ?? BODY_ERROR_KINDS.default;
  if (isMcpPath(req.path)) {
    // The JSON-RPC envelope the rest of this endpoint uses and
    // `src/cli/mcp-stdio.ts` parses.
    sendJsonRpcError(res, status, rpcCode, message);
    return;
  }
  res.status(status).json({ error: apiError, message });
}

/**
 * Build a server + transport for one new client session, connect them, and run
 * the initialize request through it.
 *
 * Deliberately does NOT touch any other session — that non-eviction is the
 * whole point of #438 §3.2. Registration is driven by `onsessioninitialized`
 * rather than by this function, because the SDK mints `transport.sessionId`
 * while *handling* the initialize request, not at construction.
 *
 * Owning the handshake (rather than returning the parts for a caller to
 * assemble) keeps the leak cleanup with the code that creates the thing being
 * leaked: a handshake that ends without initializing leaves a connected server
 * nothing holds a key to, and the registry cannot reap an entry it never
 * received.
 */
async function openSession(
  registry: McpSessionRegistry<McpServer, StreamableHTTPServerTransport>,
  buildServer: () => McpServer,
  identity: TransportIdentity,
  handshake: (transport: StreamableHTTPServerTransport) => Promise<void>,
): Promise<void> {
  const { claudeSessionId, clientId, clientName, ownerHandle, userCodex } = identity;
  const server = buildServer();

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: async (sessionId) => {
      // The bind fact (#2358 PR 3a, R3.9) was judged BEFORE the record is
      // resolved (in the POST handler). While rule 0 routes (#2358 PR
      // 3b-2b3a: flag on and the own-spawn seam set, which `index.ts`'s
      // supervisor setup does since 3b-2b4a), the record is chosen only after the bind is
      // confirmed below, so a candidate revoked at confirm never lands on
      // `tandem`. Otherwise the record is chosen here, as before.
      // Ownership (#2358, ADR-054): which record this transport belongs to.
      // Undefined while ownership is off, and then nothing below differs from
      // before. The record itself is created only once `add` has resolved
      // (`noteTransportRegistered`), because `add` may first await an LRU
      // eviction whose removal re-judges the same record.
      const routeAfterBind = ownSpawnRoutingActive();
      const owner = routeAfterBind
        ? undefined
        : resolveTransportRecord({ mcpSessionId: sessionId, claudeSessionId, clientId });
      await registry.add({
        sessionId,
        server,
        transport,
        claudeSessionId,
        clientName,
        ...(userCodex ? { userCodex } : {}),
        ...(owner ? { ownerId: owner.ownerId } : {}),
      });
      if (owner)
        noteTransportRegistered(owner.ownerId, { recordKind: owner.recordKind, clientName });
      console.error(
        `[Tandem] MCP session established: ${sessionIdForLog(sessionId)}` +
          `${claudeSessionId ? ` (claude session ${sessionIdForLog(claudeSessionId)})` : ""}` +
          `${clientName ? ` (client ${clientName})` : ""} — ${registry.size} live`,
      );
      const bound =
        ownerHandle !== undefined &&
        noteOwnerHandleBind(
          registry,
          sessionId,
          ownerHandle.candidate,
          clientId !== undefined ? "bridge" : "direct-http",
        );
      // Synchronous from `add` to here, so the entry is never seen unrouted.
      const entry = routeAfterBind ? registry.get(sessionId) : undefined;
      const routed =
        entry &&
        resolveTransportRecord({ mcpSessionId: sessionId, claudeSessionId, clientId, bound });
      if (entry && routed) {
        entry.ownerId = routed.ownerId;
        noteTransportRegistered(routed.ownerId, { recordKind: routed.recordKind, clientName });
      }
    },
    // Fires on DELETE /mcp. Dropping the entry here (rather than only in the
    // DELETE route) also covers session closes the SDK initiates itself.
    onsessionclosed: async (sessionId) => {
      await registry.close(sessionId);
      console.error(
        `[Tandem] MCP session closed: ${sessionIdForLog(sessionId)} — ${registry.size} live`,
      );
      // Last session gone ⇒ Claude is definitively absent. Clear its presence now
      // rather than letting the TTL run out — session end is positive knowledge,
      // and `tandem_status` writes `active: true` with no writer able to unset it.
      if (registry.size === 0) clearAllClaudePresence();
    },
  });

  await server.connect(transport);
  try {
    await handshake(transport);
  } finally {
    if (transport.sessionId === undefined) {
      await server.close().catch(() => {});
    }
  }
}

/**
 * Record an `initialize`'s bind fact once its entry is registered (#2358 PR 3a,
 * R3.8, R3.9). The candidate is judged again here, after `registry.add`'s
 * await, so a transport is never recorded as bound to a spawn torn down during
 * it; a bind revoked that way changes nothing else. The entry keeps the
 * spawn's serial, never the handle (R3.5). One line per bind; a not-bound
 * `initialize` that carried a handle header is logged as Ruling D7 limits it.
 * Neither line carries the handle or a raw session id.
 */
function noteOwnerHandleBind(
  registry: McpSessionRegistry<McpServer, StreamableHTTPServerTransport>,
  sessionId: string,
  candidate: BindCandidate | null,
  bindKind: BoundTransportKind,
): boolean {
  const entry = registry.get(sessionId);
  if (candidate !== null && entry !== undefined && confirmBind(candidate, sessionId)) {
    entry.boundSpawn = candidate.serial;
    entry.bindKind = bindKind;
    console.error(
      `[Tandem] MCP session ${sessionIdForLog(sessionId)} bound to Tandem's Claude's current run`,
    );
    return true;
  }
  if (shouldLogUnboundHandle()) {
    console.error(
      `[Tandem] MCP session ${sessionIdForLog(sessionId)} presented an owner handle that does not bind (stale, unknown, malformed, or its session id does not match); it connects as usual`,
    );
  }
  return false;
}

/**
 * Each live session's bind fact (#2358 PR 3a, R3.7): the spawn serial it is
 * bound to while that spawn is live, else null. Test-only; never read by
 * production code, never carries a handle.
 */
export function mcpSessionBindsForTests(): Array<{ sessionId: string; boundSpawn: number | null }> {
  return (sessions?.list() ?? []).map((entry) => ({
    sessionId: entry.sessionId,
    boundSpawn:
      entry.boundSpawn !== undefined && isSpawnLive(entry.boundSpawn) ? entry.boundSpawn : null,
  }));
}

/**
 * The Settings list of bound transports (#2358 PR 3b-2e1, ownership design
 * §3.3's Ruling C): one row per live MCP session bound to a live spawn of
 * Tandem's Claude (the `isSpawnLive` mask every reader of the bind fact
 * applies), by kind alone — never its `Mcp-Session-Id`, owner record id or
 * Claude session id, which the rows have no field for. `undefined` while
 * ownership is off, so a dark server's status carries no field; the launcher
 * status route copies each row's `kind` and nothing else.
 */
export function boundTransportKinds(): BoundTransport[] | undefined {
  if (!ownershipEnabled()) return undefined;
  const rows: BoundTransport[] = [];
  for (const entry of sessions?.list() ?? []) {
    if (entry.boundSpawn === undefined || !isSpawnLive(entry.boundSpawn)) continue;
    rows.push({ kind: entry.bindKind ?? "direct-http" });
  }
  return rows;
}

/**
 * Close every active MCP session and stop the idle reaper (graceful shutdown).
 * Named singular for backwards compatibility with its callers in `index.ts`.
 */
export async function closeMcpSession(): Promise<void> {
  stopCodexWakes();
  if (idleReaper) {
    clearInterval(idleReaper);
    idleReaper = null;
  }
  await sessions?.closeAll();
}

/** Distinct LIVE MCP clients (`isLiveEntry`) — `/health`'s loopback-only
 * `sessionCount`. See `countDistinctClients` for what it can still miscount. */
export function getMcpClientCount(): number {
  if (!sessions) return 0;
  // One `now` for the whole pass, and never `filter(isLiveEntry)` bare: filter
  // would pass the array index as `now` and every entry would read live.
  const now = Date.now();
  return countDistinctClients(sessions.list().filter((e) => isLiveEntry(e, now)));
}

/** Whether ANY MCP session is in the registry, live or left over — `/health`'s
 * `hasSession`, which readiness, `doctor` and the setup wizard read. */
export function hasAnyMcpSession(): boolean {
  return (sessions?.size ?? 0) > 0;
}

/** Whether a live MCP connection from `claudeSessionId`, opened at or after
 * `sinceMs`, exists — the launcher status route's `attached`. See
 * `hasLiveEntryFor`. Exported (rather than built inline at the route wiring) so
 * a test can reach it against a real registry. */
export function isClaudeSessionAttached(claudeSessionId: string, sinceMs: number): boolean {
  return sessions ? hasLiveEntryFor(sessions.list(), claudeSessionId, sinceMs) : false;
}

/** Whether an MCP client other than the Claude sessions `ownClaudeSessionIds`
 * is live — the launcher supervisor's `otherAiAttached` (#2196), wired in
 * `index.ts`. See `hasLiveEntryOtherThan`. */
export function isOtherMcpClientLive(ownClaudeSessionIds: ReadonlySet<string>): boolean {
  return sessions ? hasLiveEntryOtherThan(sessions.list(), ownClaudeSessionIds, Date.now()) : false;
}

/**
 * Run one idle-reap pass, returning how many sessions it closed.
 *
 * The 5-minute interval calls this rather than `registry.reapIdle()` directly,
 * so a test that forces a reap drives the exact same path production does. That
 * matters more than it looks: the invariant under test is "an attached session
 * survives a reap", and a test that instead builds its own registry is
 * asserting something weaker about a path the route never touches.
 *
 * `idleTtlMsOverride` lets such a test treat a seconds-old session as stale;
 * production omits it and gets the configured 30-minute TTL.
 */
export async function reapIdleMcpSessions(idleTtlMsOverride?: number): Promise<number> {
  return (await sessions?.reapIdle(idleTtlMsOverride)) ?? 0;
}

/**
 * Each live session's owner record id (undefined while ownership is off), for
 * tests asserting no registry entry ever names a record that does not exist
 * (#2358). Never read by production code.
 */
export function mcpSessionOwnerIdsForTests(): Array<string | undefined> {
  return (sessions?.list() ?? []).map((entry) => entry.ownerId);
}

/**
 * How many live sessions are currently pinned by an open SSE stream. Exported
 * for tests to assert the counter balances — a leak here would show up only as
 * sessions that stop being reapable, which is silent until the cap is hit.
 */
export function getPinnedMcpSessionCount(): number {
  return (sessions?.list() ?? []).filter((entry) => entry.openStreams > 0).length;
}

/**
 * Start the MCP server on stdio (legacy, used as fallback via TANDEM_TRANSPORT=stdio).
 *
 * `ports` are the live `TANDEM_PORT` / `TANDEM_MCP_PORT` values `index.ts`
 * resolves once — the same ones the HTTP path threads into its diagnostics
 * deps. Without them `tandem_diagnostics` in stdio mode probed the DEFAULT
 * ports on a moved install, reported them not listening and prescribed a
 * second instance (#1806's server-side twin). Nothing here re-parses env.
 *
 * `transport` is a test seam: an `InMemoryTransport` in place of the process
 * stdio, so a test can call `tandem_diagnostics` and see what was threaded.
 */
export async function startMcpServerStdio(
  ports: { wsPort: number; mcpPort: number },
  transport: Transport = new StdioServerTransport(),
): Promise<void> {
  // Licence admission (#1521). Stdio server mode is reached only by
  // hand-setting `TANDEM_TRANSPORT=stdio`; refused at start with a raw
  // responder that answers every request with the same error `/mcp` sends.
  // Not re-checked mid-session — an accepted residual for an env-only mode.
  const refusal = aiRefusal();
  if (refusal) {
    console.error("[Tandem] Stdio MCP refused: AI features are unlicensed");
    transport.onmessage = (msg) => {
      const answer = licenseRefusalRpcBody(msg, refusal);
      if (answer === null) return;
      transport.send(answer as Parameters<Transport["send"]>[0]).catch((err: unknown) => {
        console.error("[Tandem] Stdio licence refusal could not be sent:", err);
      });
    };
    await transport.start();
    return;
  }
  const server = createMcpServer({
    version: APP_VERSION,
    transport: "stdio",
    wsPort: ports.wsPort,
    mcpPort: ports.mcpPort,
  });
  await server.connect(transport);
}

/**
 * Snapshot the number of registered MCP tools from a server instance.
 *
 * Uses `_registeredTools`, a private field of McpServer (SDK 1.30.0, plain object keyed
 * by tool name). Returns null if the field is absent or not a plain object — callers
 * should log and surface null rather than silently returning 0.
 *
 * NOTE: This relies on a private SDK field. If the SDK renames it, this returns null
 * (not 0), which is surfaced to the client so maintainers can detect shape drift.
 */
function snapshotToolCount(server: McpServer): number | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools = (server as any)._registeredTools;
  if (tools === null || tools === undefined || typeof tools !== "object" || Array.isArray(tools)) {
    console.error("[Tandem] /api/info: _registeredTools shape drift — cannot snapshot tool count");
    return null;
  }
  return Object.keys(tools).length;
}

/** Start the MCP server on HTTP using Streamable HTTP transport. Returns the http.Server for lifecycle management. */
export interface LauncherWiring {
  /** Late-bound: the supervisor is created in `src/server/index.ts` *after*
   * this function returns. Routes call this getter on each request. */
  getSupervisor: () => import("../launcher/supervisor.js").Supervisor | null;
  /** Why the supervisor is null. Surfaced in `GET /api/launcher/status`. */
  unavailableReason: () => import("../../shared/launcher/contract.js").LauncherUnavailableReason;
  /** Create + start the supervisor from null. Only reachable via
   * `POST /api/launcher/start` in the `deferred-autostart` state (#1236). */
  startSupervisor: () => Promise<void>;
}

export async function startMcpServerHttp(
  port: number,
  host = DEFAULT_BIND_HOST,
  token?: string,
  /**
   * Resolved LAN IP for the Host-header allowlist.
   * Passed when TANDEM_BIND_HOST is non-loopback so that browsers on the LAN
   * (which send e.g. `Host: 192.168.1.50:3479`) pass the DNS-rebinding check.
   * undefined for loopback binds — only localhost/127.0.0.1/tauri.localhost allowed.
   */
  resolvedLanIP?: string,
  /** Launcher route wiring. Omitted in tests; routes simply not registered. */
  launcher?: LauncherWiring,
  /**
   * Hocuspocus' live (TANDEM_PORT-resolved) port — threaded into the
   * /api/diagnostics self-probe so an overridden instance doesn't report
   * itself "not running". index.ts resolves it once; tests can omit it.
   */
  wsPort: number = DEFAULT_WS_PORT,
  /**
   * Graceful-shutdown wiring for POST /api/shutdown (#1088). Provided by the
   * entry point in HTTP mode; omitted in tests → route not registered.
   */
  shutdownWiring?: import("./routes/shutdown.js").ShutdownRouteDeps,
  /**
   * Where the built client is served from. Defaults to the bundle's sibling
   * `client/` directory, which does not exist under tsx or vitest — a test
   * passes a directory of its own to exercise the static mount (#2404).
   */
  clientDir: string = CLIENT_DIST,
  /**
   * Models-route wiring (#1123). `localModelResolvesNow` is the local-model
   * collaborator's one sanctioned export across the dark audit, handed in by
   * `index.ts` so this module never imports `local-model/`. It answers the
   * closed `LocalModelState` (#1123 part B, R1.3). Omitted in tests: the
   * chat-answerer GET then answers `none`.
   */
  modelsWiring?: { localModelResolvesNow?: () => LocalModelState },
): Promise<Server> {
  // ADR-056: `main()` refuses a non-loopback bind before getting here. This is
  // the function that calls `listen`, so the guard also covers a future
  // caller that never goes through `main()`. It is a backstop, not the
  // refusal: reached from `main()` it would land after the store lock and the
  // port kills, and its rejection exits through `main().catch` without
  // `shutdown()`. The early refusal is what keeps that path unreachable.
  if (!LAN_BIND_ENABLED && isNonLoopback(host)) {
    throw new Error(
      `Refusing to listen on ${host}: listening beyond this computer ships dark (ADR-056)`,
    );
  }
  // Typed as the stricter of the two consumers' shapes (the handler requires
  // `version`; the tool deps make it optional), so one literal can feed both
  // the per-session MCP servers and the /api/diagnostics route.
  const diagnosticsDeps: DiagnosticsHandlerDeps = {
    version: APP_VERSION,
    transport: "http",
    wsPort,
    mcpPort: port,
  };
  const buildServer = () => createMcpServer(diagnosticsDeps);
  const registry = createMcpSessionRegistry<McpServer, StreamableHTTPServerTransport>({
    // Ownership (#2358): a transport leaving the registry re-judges its record's
    // attachment (ownership design §3.4). A no-op while ownership is off.
    onRemoved: (entry) => {
      noteTransportChanged(entry.ownerId);
      // PR 3a (R3.4): a removed transport's bind fact goes with it.
      if (entry.boundSpawn !== undefined) noteBoundTransportRemoved(entry.sessionId);
    },
  });
  sessions = registry;
  // Attachment is judged from the registry's own counters, never a second copy.
  setTransportView(() => registry.list());

  // Snapshot the tool count from a throwaway instance. There is no longer a
  // boot-time singleton server to read it from (each client session owns its
  // own), but registrations are unconditional in createMcpServer(), so any
  // instance yields the same count for the process lifetime. The instance is
  // never connected, so it holds no transport, timer, or listener to clean up.
  const toolCount = snapshotToolCount(buildServer());

  // Idle reaper (#438 §6.4). Required, not optional: without it the map grows
  // for every client that vanishes without a DELETE (crash, SIGKILL, closed
  // laptop). unref() so it never holds the process open; closeMcpSession()
  // clears it so a repeated start/stop (tests) doesn't accumulate intervals.
  if (idleReaper) clearInterval(idleReaper);
  idleReaper = setInterval(
    () => {
      void reapIdleMcpSessions();
    },
    5 * 60 * 1000,
  );
  idleReaper.unref();

  // We need different body parser limits: 100kb for MCP (SDK default) and
  // route-sized limits for /api (70MB for upload). createMcpExpressApp applies
  // express.json() at its root with the 100kb limit, and the SDK sub-app is
  // mounted at the ROOT above every /api registrar, so whichever parser runs
  // first owns the body. Solution (#1981): a pre-parse router mounted directly
  // above `app.use(mcpApp)` parses each route listed in
  // ROUTE_OWNED_BODY_PARSERS at its own limit — after auth, loopback and both
  // Host checks — and every other body is left to the SDK's parser.
  const { default: express } = await import("express");
  const app = express();

  // Auth middleware: validates Bearer token for all non-loopback requests.
  // Runs before per-route apiMiddleware; loopback bypass preserves DNS-rebinding
  // for loopback callers. Rate-limit and token checks apply to non-loopback
  // requests only.
  // Loopback (127.0.0.1, ::1, ::ffff:127.0.0.1) is always exempt —
  // Claude Code zero-config is preserved.
  //
  // Mutable ref: `POST /api/rotate-token` swaps the token without a server restart.
  const tokenRef = { current: token ?? null };
  const authMiddleware = createAuthMiddleware(() => tokenRef.current);

  // DNS-rebinding middleware: extend the Host-header allowlist with the resolved
  // LAN IP when binding non-loopback. For loopback binds resolvedLanIP is
  // undefined and this falls back to the standard localhost-only middleware.
  const lanAwareApiMiddleware = resolvedLanIP
    ? createApiMiddleware([resolvedLanIP])
    : apiMiddleware;

  // Large body parser (up to 70MB). Reached through the pre-parse router for
  // API_UPLOAD only (see ROUTE_OWNED_BODY_PARSERS); in the registrars it is a
  // backstop that skips the already-parsed body. NOT mounted globally — other
  // routes (MCP, /health) use the SDK's own parser.
  const largeBody = express.json({ limit: "70mb" });

  // SDK app provides express.json() (100kb limit) + DNS rebinding protection.
  // When binding non-loopback, pass allowedHosts so the SDK's hostHeaderValidation
  // activates for /mcp (port-agnostic hostname matching). This closes the
  // DNS-rebinding gap that would otherwise exist because authMiddleware's loopback
  // bypass runs before the SDK's host-header check on the inner mcpApp.
  // The SDK strips the port via URL.hostname, so we supply bare hostnames only.
  const allowedHosts = resolvedLanIP
    ? ["127.0.0.1", "localhost", "[::1]", resolvedLanIP, TAURI_HOSTNAME]
    : undefined;
  const mcpApp = createMcpExpressApp({ host, ...(allowedHosts ? { allowedHosts } : {}) });
  // The same Host check as mcpApp's first layer, built from the same inputs, so
  // the pre-parse router (#1981) refuses exactly what mcpApp would refuse.
  const sdkHostGate = sdkHostValidationFor(host, allowedHosts);

  /**
   * Route a non-initialize request to its existing session.
   *
   * Every `handleRequest` on this server runs inside `runWithMcpContext` — one
   * uniform rule rather than "only where a tool call can be dispatched today",
   * so a future SDK that dispatches over another verb can't silently lose the
   * caller's identity. Returns the entry so callers that need post-dispatch
   * work (DELETE) can act on it; returns undefined when it already answered 404.
   *
   * `onEntry` runs after the resolve+touch and **before** `handleRequest`, and
   * deliberately outside `runWithMcpContext` — the invariant that the
   * AsyncLocalStorage run wraps the *entire awaited* `handleRequest` must not
   * move. Before-the-await is the only placement that works for the GET route:
   * a standalone SSE stream's `handleRequest` does not resolve until the stream
   * closes, so anything after the await would mark the stream open exactly once
   * it had already ended. "Simplify this to after the dispatch" is silently
   * wrong; leave it here.
   */
  async function dispatchToSession(
    req: import("express").Request,
    res: import("express").Response,
    body: unknown,
    errorId: unknown = null,
    onEntry?: (entry: McpSessionEntry<McpServer, StreamableHTTPServerTransport>) => void,
  ) {
    const entry = registry.get(readMcpSessionHeader(req));
    if (!entry) {
      // 404, not 503: the old single-transport code answered "No active
      // session" for a *stale* id, which reads as "server is down" when the
      // truth is "that session is gone, re-initialize".
      sendJsonRpcError(res, 404, -32001, "Session not found", errorId);
      return undefined;
    }
    registry.touch(entry.sessionId);
    onEntry?.(entry);
    // Any request on a transport re-judges its owner record (ownership design
    // §3.4); after `onEntry`, so a GET's stream counts are already updated.
    noteTransportChanged(entry.ownerId);
    // Before the dispatch, so a wake counts as answered when its poll begins.
    noteCodexRequest(registry.list, entry, body, isLoopback(req.socket.remoteAddress));
    await runWithMcpContext(
      {
        claudeSessionId: entry.claudeSessionId,
        mcpSessionId: entry.sessionId,
        // The TCP peer, never the Host header (#1952). Per request, not per session:
        // a session id is a bearer value any peer holding it can present.
        peerIsLoopback: isLoopback(req.socket.remoteAddress),
        ...(entry.ownerId !== undefined ? { ownerId: entry.ownerId } : {}),
      },
      () => entry.transport.handleRequest(req, res, body),
    );
    return entry;
  }

  /**
   * Close the session a refused request named, if it names a live one (#1521).
   * `registry.close` does not route through `onsessionclosed` (that fires on
   * DELETE), so the last-session presence clear it would have done is repeated
   * here.
   */
  async function closeRefusedSession(req: import("express").Request): Promise<void> {
    const entry = registry.get(readMcpSessionHeader(req));
    if (!entry) return;
    await registry.close(entry.sessionId);
    console.error(
      `[Tandem] MCP session ${sessionIdForLog(entry.sessionId)} closed: AI features are unlicensed`,
    );
    if (registry.size === 0) clearAllClaudePresence();
  }

  mcpApp.post("/mcp", async (req: import("express").Request, res: import("express").Response) => {
    const body = req.body as unknown;

    // Licence admission (#1521). FIRST, above the `isInit` branch and above
    // session lookup, so a future sessionless (2026-07-28) branch cannot sit
    // outside it — and so a client re-POSTing a stale session id hears the
    // licence reason every time, never a 404 that reads as "re-initialize".
    //
    // Answered as HTTP 200 + `application/json`: the only shape the SDK client
    // hands to `onmessage` unmodified, which makes `Client.connect` reject with
    // an `McpError` carrying `data`. No session is created for a refused
    // `initialize`.
    const refusal = aiRefusal();
    if (refusal) {
      const answer = licenseRefusalRpcBody(body, refusal);
      if (answer === null) res.status(202).end();
      else res.status(200).json(answer);
      await closeRefusedSession(req);
      return;
    }

    const isInit =
      isInitializeRequest(body) || (Array.isArray(body) && body.some(isInitializeRequest));

    if (isInit) {
      const claudeSessionId = readClaudeSessionHeader(req);
      const clientId = readTandemClientIdHeader(req);
      // PR 3a: the owner handle is read only while ownership is on; a dark
      // server ignores the header entirely (no fact, no log line, no state).
      const rawHandle = ownershipEnabled() ? readOwnerHandleHeader(req) : undefined;
      const ownerHandle =
        rawHandle !== undefined ? { candidate: judgeBind(rawHandle, claudeSessionId) } : undefined;
      // From the element that IS the initialize, in a batch too (#2199).
      const clientName = readClientName(
        Array.isArray(body) ? body.find(isInitializeRequest) : body,
      );
      try {
        // handleRequest is what mints the session id and fires
        // onsessioninitialized, so the registry entry appears during this call.
        // The context below carries no `ownerId`: no tool call can ride an
        // initialize (the SDK refuses a batch containing one), and the
        // transport's record does not exist until onsessioninitialized.
        await openSession(
          registry,
          buildServer,
          {
            claudeSessionId,
            clientId,
            clientName,
            userCodex: isUserCodex(req.headers, clientName),
            ...(ownerHandle !== undefined ? { ownerHandle } : {}),
          },
          (transport) =>
            runWithMcpContext(
              { claudeSessionId, peerIsLoopback: isLoopback(req.socket.remoteAddress) },
              () => transport.handleRequest(req, res, body),
            ),
        );
      } catch (err) {
        console.error("[Tandem] Failed to create new MCP session:", err);
        if (!res.headersSent) {
          sendJsonRpcError(res, 500, -32603, "Internal error", jsonrpcId(body));
        }
      }
      return;
    }

    await dispatchToSession(req, res, body, jsonrpcId(body));
  });

  // GET opens the standalone server→client SSE stream. While it is open the
  // client is demonstrably attached, so the session is pinned against the idle
  // reaper (see transport-registry.ts). The increment and the matching `close`
  // listener must stay **adjacent and synchronous with nothing fallible between
  // them**: anything that throws in the gap pins the session permanently, and
  // only LRU eviction would ever reclaim it.
  //
  // Registering before `handleRequest` is also what balances the SDK's
  // rejection paths (409 "one stream per session", 405, 400) — `res` is still
  // open at that point, so `close` is guaranteed to fire and undo the pin.
  mcpApp.get("/mcp", async (req: import("express").Request, res: import("express").Response) => {
    // Licence pre-lookup (#1521), deliberately HERE and not in
    // `dispatchToSession`: that helper is shared with POST and DELETE and
    // touches the session. 403, never 200 — a 200 would be fed to the SDK's SSE
    // parser and silently reconnect. SDK clients never read this body; it helps
    // non-SDK consumers. The stream pin is never taken.
    const refusal = aiRefusal();
    if (refusal) {
      sendAiRefusal(res, refusal);
      await closeRefusedSession(req);
      return;
    }
    await dispatchToSession(req, res, req.body, null, (entry) => {
      registry.noteStreamOpened(entry.sessionId);
      // `once`, not `on`. A duplicate `close` would decrement a count that can
      // legitimately be 2 mid-stream-reconnect, and `noteStreamClosed`'s floor
      // at 0 does not catch that — it only stops the count going negative, so a
      // double decrement from 2 would unpin a live client.
      //
      // Ownership (#2358) comes LAST inside the listener, after both registry
      // writes, and its call cannot throw (every ownership entry point is
      // total). `streamEver` is set only for a stream that was actually
      // established — a GET the SDK rejected (405/406/409/400) answered with
      // another status — and only while ownership is on. A rejected GET still
      // bumps `openStreams` for its short life (today's behaviour), which reads
      // as attached for that moment; its close re-judges the record, like any
      // other request would.
      res.once("close", () => {
        registry.noteStreamClosed(entry.sessionId);
        if (ownershipEnabled() && res.statusCode === 200 && res.headersSent) {
          entry.streamEver = true;
        }
        noteTransportChanged(entry.ownerId);
      });
    });
  });

  // DELETE — on success the SDK tears the session down and fires
  // onsessionclosed, which is what removes the registry entry (see
  // openSession). On a *rejected* delete (unknown session, stale
  // Mcp-Protocol-Version) the SDK's webStandardStreamableHttp responds 4xx
  // without calling onsessionclosed and leaves the session exactly as it
  // was -- confirmed against the installed SDK's handleDeleteRequest, which
  // this Node transport reaches via @hono/node-server's request adapter, so
  // `res.statusCode` reflects the real outcome by the time handleRequest
  // resolves.
  mcpApp.delete("/mcp", async (req: import("express").Request, res: import("express").Response) => {
    const entry = await dispatchToSession(req, res, req.body);
    // Belt-and-braces: onsessionclosed normally does this, so this is a no-op
    // in the success path. Gated on the delete having actually succeeded (200)
    // -- otherwise a rejected delete would force-close a session the SDK
    // deliberately chose to keep alive, stranding a client that still holds a
    // valid session id.
    if (entry && res.statusCode === 200) await registry.close(entry.sessionId);
  });

  mcpApp.use(bodyErrorHandler);

  // NOTE: there is deliberately NO license-webhook route here. License issuance
  // lives entirely in `infra/license-issuance-worker/` — a Cloudflare Worker that
  // Polar can actually reach. The old `/webhooks/license` handler was mounted
  // ahead of authMiddleware with no Host check (an unauthenticated,
  // DNS-rebinding-reachable POST usable as a Tandem-presence oracle) and signed
  // with an invented `t=,v1=` scheme Polar never sends. Removed in #1116
  // follow-up; do not re-add a payment-processor endpoint to a server that binds
  // to loopback.

  // Auth middleware for /mcp and /api/* — mounted BEFORE the per-route DNS-rebinding
  // check and, for /api, BEFORE enforceLoopbackMutation too. Express dispatches
  // middleware in registration order and every one of those checks is attached later in
  // this same function, so a request that fails auth AND a Host check is answered 401 by
  // auth, never 403 by the Host check.
  //
  // There are TWO Host checks in front of /api/*, not one. `app.use(mcpApp)` below mounts
  // the SDK sub-app at the ROOT with no path prefix, and createMcpExpressApp installs its
  // hostHeaderValidation as a bare app.use INSIDE that sub-app — so every request that
  // reaches that line, /api/* included, passes through the SDK's Host check, and it is
  // registered before registerApiRoutes attaches lanAwareApiMiddleware per route. The
  // real /api chain is therefore:
  //     authMiddleware -> enforceLoopbackMutation -> mcpApp's hostHeaderValidation +
  //     express.json -> the route's lanAwareApiMiddleware -> handler
  // (SDK 1.31 moved express.json after the Host check; before that it ran first.)
  // A route listed in ROUTE_OWNED_BODY_PARSERS (#1981) takes one more branch, through
  // the pre-parse router mounted directly above mcpApp:
  //     authMiddleware -> enforceLoopbackMutation -> a copy of the SDK Host check ->
  //     lanAwareApiMiddleware -> the route-sized parser -> mcpApp (Host check again;
  //     its express.json skips the parsed body) -> the registration -> handler
  // so on those routes the body is read only after BOTH Host checks.
  // The SDK check fires first and answers with a JSON-RPC body ("Invalid Host: evil.com");
  // lanAwareApiMiddleware narrows it further per route, rejecting hosts the SDK's list
  // admits (e.g. "localhost:PORT") with {"error":"FORBIDDEN"}. Reading a
  // 403 on /api without checking the body will attribute it to the wrong middleware.
  //
  // Loopback is always exempt from auth (Claude Code zero-config), so this ordering has no
  // security effect either way — both Host checks still run unconditionally for a
  // loopback-bypassing caller, just after auth instead of before.
  // /health and /.well-known/* never reach authMiddleware at all: they're registered
  // directly on `app`, outside both the /api and /mcp prefixes this middleware is mounted
  // on. They are also registered ABOVE `app.use(mcpApp)`, so they never reach the SDK Host
  // check either — /health carries its own lanAwareApiMiddleware, the metadata routes are
  // deliberately unguarded (they must be reachable before auth is established).
  // Note: all channel routes use /api/channel-* paths (covered by /api below).
  app.use("/mcp", authMiddleware);
  app.use("/api", authMiddleware);

  // #1320: /api is loopback-only for every method except GET/HEAD/OPTIONS, with
  // the channel/Cowork transport carved out by name. Mounted AFTER auth so an
  // unauthenticated LAN peer gets 401 rather than a map of which routes exist,
  // and BEFORE every registrar below so a route added later inherits it without
  // its author having to know this rule.
  app.use("/api", enforceLoopbackMutation);

  // Health endpoint — lanAwareApiMiddleware protects against DNS rebinding.
  // Auth-exempt: health is public diagnostic info.
  // Invariant 7: omit hasSession when request is non-loopback (session presence leaks).
  app.get(
    API_HEALTH,
    lanAwareApiMiddleware,
    makeHealthHandler({
      version: APP_VERSION,
      hasSession: hasAnyMcpSession,
      sessionCount: getMcpClientCount,
      getSubscriberCount,
      getPushLiveness: getPushConsumerLiveness,
      getDeliveryState: (externalConsumerCount, now) =>
        getDeliveryState(now ?? Date.now(), externalConsumerCount),
      // #1521: the one licence decision, read in a file that already imports it.
      aiRefused: () => aiRefusal() !== null,
      isShuttingDown,
      // #2358 PR 3b-2e2: the stall banner's flag-on wording and hide. The
      // seam answers false on every dark server, so nothing below is asked.
      deliveryRoundsKeyed,
      tandemClaudeWokenAt: () => launcher?.getSupervisor()?.wokenAt?.() ?? null,
    }),
  );

  // RFC 9728 Protected Resource Metadata — declares Bearer auth via header.
  // Newer Claude Code versions probe this before connecting to MCP.
  // resource uses literal "127.0.0.1" (invariant 6 — never req.host or a detected LAN IP).
  // Auth-exempt: these endpoints must be reachable before auth is established.
  const protectedResource = (_req: import("express").Request, res: import("express").Response) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.json({
      resource: `http://127.0.0.1:${port}/mcp`,
      bearer_methods_supported: ["header"],
      authorization_servers: [`http://127.0.0.1:${port}`],
    });
  };
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);
  app.get("/.well-known/oauth-protected-resource", protectedResource);

  // Route-sized /api body parsing (#1981). MUST sit directly above the SDK
  // sub-app: the SDK's root express.json (100kb) would otherwise read every /api
  // body first, and body-parser skips a stream that is already consumed. A
  // preflight leaves it untouched (its CORS answer comes from the registrations);
  // for the rest its first layer is the SDK Host check (copy), then
  // lanAwareApiMiddleware, then the parser — it never answers a success. See
  // api-body-preparse.ts.
  //
  // The two local-model settings POSTs are also tested for Tandem's own window
  // here, before their body is read (#2404). `boundAddress` is filled in by the
  // listen callback below, so the policy compares against the port actually
  // bound; until then only the desktop WebView's origins can match.
  let boundAddress: BoundAddress | null = null;
  const modelsDevOrigin = resolveModelsDevOrigin(
    process.env[MODELS_DEV_ORIGIN_ENV],
    devAllowanceBuild(process.argv),
  );
  if (modelsDevOrigin.log) console.error(modelsDevOrigin.log);
  const modelsOwnWindow = createOwnWindowPolicy({
    getBound: () => boundAddress,
    allowance: modelsDevOrigin.origin,
    // The desktop window's origins count only on the desktop app's own server.
    desktop: isTauriSidecar(),
  });
  app.use(
    createApiBodyPreParser({
      sdkHostGate,
      mw: lanAwareApiMiddleware,
      largeBody,
      ...ownWindowGates(modelsOwnWindow),
    }),
  );

  // Mount SDK app (handles /mcp with 100kb body parser + DNS rebinding). Its
  // parser reads every body the pre-parse router above did not.
  app.use(mcpApp);

  // --- REST API for browser-initiated file opening ---
  registerApiRoutes(
    app,
    largeBody,
    token,
    lanAwareApiMiddleware,
    (newToken) => {
      tokenRef.current = newToken;
    },
    () => tokenRef.current,
    {
      version: APP_VERSION,
      toolCount,
      mcpSdkVersion: MCP_SDK_VERSION,
      storagePath: SESSION_DIR,
      getTokenFilePath,
      tokenFileIsAuthoritative,
      changelogPath: CHANGELOG_PATH,
      workflowsPath: WORKFLOWS_PATH,
      // First-run auto-open's resolver (#2605). Always sent: Replay restores the file from the
      // pristine text baked into this bundle, recreating it when it is missing.
      welcomePath: resolveWelcomeSamplePath,
      licensePath: LICENSE_PATH,
      transport: "http",
      bindHost: host,
      bindPort: port,
      getGenerationId,
    },
    diagnosticsDeps,
    shutdownWiring,
    // #1521: activation resumes a launcher the licence refused (late-bound); the
    // licence routes trust only Tandem's own window or no Origin (#1199 dry run).
    { getSupervisor: launcher?.getSupervisor, ownWindow: modelsOwnWindow },
  );

  // --- Channel support endpoints ---
  registerChannelRoutes(app, lanAwareApiMiddleware);

  // --- Integration wizard endpoints (#477 PR 3c-i) ---
  // Wizard reads existing entries (PR 3a), reads/writes the integrations file
  // (PR 1), and stores per-integration secrets in the OS keychain (PR 3b).
  // Behind a feature flag at the client level — endpoints are always mounted
  // so future programmatic clients (CLI TTY mode, plugins) can use them too.
  registerIntegrationsRoutes(app, largeBody, lanAwareApiMiddleware, {
    store: createIntegrationsStore(resolveAppDataDir()),
    keychain: createKeychain(),
    readExisting: readExistingTandemEntries,
    serverVersion: APP_VERSION,
    // A wizard Apply that wrote a claude-code entry refreshes the launcher's
    // "configured" answer (#2180) and starts Tandem's Claude when it should
    // (#2197). With no supervisor yet (deferred autostart, disabled by env,
    // or the moment between bind and `startLauncherSupervisor`) the answer is
    // `undefined` → "unknown": the boot start reads the new entry itself.
    // `startAfterSetup` never rejects, and the route guards it anyway (#2125).
    onClaudeCodeApplied: launcher ? () => launcher.getSupervisor()?.startAfterSetup() : undefined,
    // The v1.0 walkthrough marker (#2198): the first-run GET reads it, Keep
    // and a successful Apply write it. The supervisor's boot hold reads the
    // same predicate (wired in index.ts).
    walkthrough: {
      isPending: () => isWalkthroughPending(resolveAppDataDir(), APP_VERSION),
      markConfirmed: (via) => markWalkthroughConfirmed(resolveAppDataDir(), APP_VERSION, via),
    },
  });

  // --- Auto-launcher endpoints (#477 PR 4b) ---
  // Status, single-use nonce, relaunch, start-fresh, and a narrow
  // working-directory POST that bypasses the integrations apply-nonce
  // rotation. `launcher` is optional — if omitted (tests, future stdio
  // hardening), the routes are not registered and clients get 404.
  if (launcher) {
    const [{ registerLauncherRoutes }, { getSkillRefreshError }] = await Promise.all([
      import("../launcher/api-routes.js"),
      import("../integrations/apply.js"),
    ]);
    registerLauncherRoutes(app, lanAwareApiMiddleware, {
      getSupervisor: launcher.getSupervisor,
      unavailableReason: launcher.unavailableReason,
      startSupervisor: launcher.startSupervisor,
      store: createIntegrationsStore(resolveAppDataDir()),
      settingsBase: resolveAppDataDir(),
      getSkillRefreshError,
      isClaudeSessionAttached,
      boundTransports: boundTransportKinds,
      // Tandem's own auto-opened documents. `welcome.md` opens on first run and
      // `CHANGELOG.md` after every upgrade, both from inside the app bundle —
      // which on Windows sits under `%LOCALAPPDATA%`, i.e. INSIDE the user's
      // home directory, and therefore passes every validity check the drift
      // preview applies. Without this list the two states every desktop user
      // passes through would each open with a suggestion to move Claude into
      // Tandem's install directory.
      bundledDocDirs: resolveBundledDocDirs(),
    });
  }

  // --- Models registry secrets endpoints (#659) ---
  // Outbound third-party API keys (Anthropic, OpenAI, Gemini, etc.) live in
  // the OS keychain under a separate `tandem-models` service so they can't
  // accidentally collide with inbound MCP-client auth tokens. Same security
  // gates as the integration secret routes (origin allowlist +
  // loopback-for-mutation, 503 on keychain unavailability).
  registerModelsRoutes(app, largeBody, lanAwareApiMiddleware, {
    keychain: createKeychain({ service: KEYCHAIN_SERVICE_MODELS }),
    ownWindow: modelsOwnWindow,
    localModelResolvesNow: modelsWiring?.localModelResolvesNow,
  });
  registerCodexWakeRoutes(app, largeBody, lanAwareApiMiddleware, modelsOwnWindow);

  // Serve built client assets when present (populated by `vite build`).
  // Registered after every /mcp, /api, /health and channel route, so those are
  // answered before a request can reach it. See client-static.ts for the
  // framing headers every response from here carries (#2404).
  if (existsSync(clientDir)) {
    mountClient(app, clientDir);
    console.error(`[Tandem] Serving client from ${clientDir}`);
  } else {
    console.error(`[Tandem] No client dist at ${clientDir} — run 'npm run build' first`);
  }

  // The OUTER-app half of the JSON error handler (#1822 item 3). Registered
  // LAST, because Express offers an error to the handlers registered after the
  // layer that raised it — anything above this line can throw into it, nothing
  // below could. Without it a rejected promise from any `/api` route handler,
  // or a `URIError` from the router's own param decode (`GET
  // /api/models/secrets/%zz`), still reached `finalhandler` and served
  // `err.stack` with absolute `node_modules` frames. See the docblock on
  // `bodyErrorHandler`; the `mcpApp` copy above answers the sub-app's own body
  // parser and is not a substitute for this one.
  app.use(bodyErrorHandler);

  return new Promise<Server>((resolve, reject) => {
    const httpServer = app.listen(port, host, () => {
      httpServer.removeListener("error", reject);
      httpServer.on("error", (err: Error) => console.error("[Tandem] HTTP server error:", err));
      // What the listener is REALLY bound to, not the configured values: a
      // caller that listens on port 0 must not make `http://127.0.0.1:0` an
      // accepted origin (#2404).
      const addr = httpServer.address();
      boundAddress =
        addr !== null && typeof addr === "object"
          ? { address: addr.address, port: addr.port }
          : null;
      // The self-arm wake transport (ADR-049). Attached to the http.Server
      // rather than the Express app because it is a protocol upgrade — it
      // carries its own guard, and `resolvedLanIP` is passed only so the Host
      // allowlist matches the rest of the surface. The loopback check inside
      // rejects a LAN peer regardless.
      attachWakeSocket(httpServer, resolvedLanIP ? [resolvedLanIP] : []);
      console.error(`[Tandem] MCP HTTP server on http://${host}:${port}/mcp`);
      resolve(httpServer);
    });
    httpServer.on("error", reject);
  });
}
