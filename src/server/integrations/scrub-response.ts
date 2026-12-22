import {
  isLoopbackRequest,
  type PeerRequest,
  scrubPathForCaller,
  scrubUrlForCaller,
} from "../mcp/routes/_shared.js";
import type { McpEntry } from "./apply.js";
import type { EntryValidation, ExistingMcpInstall } from "./existing-config.js";
import { scrubCurrency } from "./stale-entry-nudge.js";

const MANUAL_EDIT_FILES: ReadonlySet<ExistingMcpInstall["manualEditFile"]> = new Set([
  "opencode.json",
  "opencode.jsonc",
  "config.toml",
]);

/**
 * Scrub the GET /api/integrations/existing response for non-loopback callers (#1294).
 *
 * `configPath`, `command`, `args`, `url`, `type`, `reason`, and `errorMessage`
 * are reduced by allowlist + type check (#1558) so no home layout, credentials,
 * or arbitrary untyped objects cross to a LAN peer.
 */
export function scrubExistingInstalls(req: PeerRequest, installs: ExistingMcpInstall[]) {
  if (isLoopbackRequest(req)) return installs;
  return installs.map((install) => ({
    ...install,
    target: { ...install.target, configPath: scrubPathForCaller(req, install.target.configPath) },
    ...(install.tandemEntry === undefined
      ? {}
      : { tandemEntry: scrubMcpEntry(req, install.tandemEntry) }),
    ...(install.channelEntry === undefined
      ? {}
      : { channelEntry: scrubMcpEntry(req, install.channelEntry) }),
    ...(install.tandemValidation === undefined
      ? {}
      : { tandemValidation: scrubValidation(install.tandemValidation) }),
    ...(install.channelValidation === undefined
      ? {}
      : { channelValidation: scrubValidation(install.channelValidation) }),
    ...(install.tandemCurrency && { tandemCurrency: scrubCurrency(install.tandemCurrency) }),
    ...(install.channelCurrency && { channelCurrency: scrubCurrency(install.channelCurrency) }),
    ...(install.tandemDisabled ? { tandemDisabled: true as const } : {}),
    ...(MANUAL_EDIT_FILES.has(install.manualEditFile)
      ? { manualEditFile: install.manualEditFile }
      : {}),
    ...(install.errorMessage === undefined
      ? {}
      : { errorMessage: "Could not read the configuration file." }),
  }));
}

/**
 * Reduce every caller-visible field of a surfaced MCP entry: `command` and each
 * `args` element to a basename, `url` to its scheme + authority, `type` to the
 * declared literals (`"http"` | `"remote"`), and a non-string `args` element to
 * a fixed placeholder (#1558).
 */
function scrubMcpEntry(req: PeerRequest, entry: McpEntry): McpEntry {
  return {
    ...(entry.type === "http" || entry.type === "remote" ? { type: entry.type } : {}),
    ...(typeof entry.url === "string" ? urlField(scrubUrlForCaller(req, entry.url)) : {}),
    ...(typeof entry.command === "string"
      ? { command: scrubPathForCaller(req, entry.command) }
      : {}),
    ...(Array.isArray(entry.args)
      ? {
          args: entry.args.map((a) =>
            typeof a === "string" ? scrubPathForCaller(req, a) : NON_STRING_ARG,
          ),
        }
      : {}),
  };
}

function urlField(url: string | undefined): { url?: string } {
  return url === undefined ? {} : { url };
}

const NON_STRING_ARG = "[non-string]";

function scrubValidation(v: EntryValidation): EntryValidation {
  if (v.reason === undefined) return v;
  return { status: v.status, reason: VALIDATION_REASON[v.status] };
}

const VALIDATION_REASON: Record<EntryValidation["status"], string> = {
  valid: "Entry matches the expected shape.",
  "invalid-shape": "Entry does not match the expected shape.",
  "invalid-url": "Entry url is not a loopback http URL.",
  "invalid-command": "Entry command is not the expected launcher.",
  "invalid-args": "Entry arguments do not match the expected shape.",
};
