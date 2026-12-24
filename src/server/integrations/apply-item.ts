/** One item of `POST /api/integrations/apply`: OpenCode's and Codex's writes, and any failure. */

import {
  type ApplyItemResult,
  type CodexIntegration,
  ERROR_CODE_PATH_REJECTED,
  ERROR_CODE_WRITE_FAILED,
  type IntegrationConfig,
  type OpenCodeIntegration,
} from "../../shared/integrations/contract.js";
import { ERROR_CODE_OWN_WINDOW_ONLY } from "../../shared/models/contract.js";
import { getWakeEndpoint } from "../events/wake-socket.js";
import { TANDEM_MCP_ENDPOINT } from "./apply.js";
import { applyCodexConfig, removeCodexTandemEntry, repliesHeld } from "./codex-config.js";
import { applyOpencodeConfig, removeOpencodeTandemEntryOrThrow } from "./opencode-config.js";
import {
  installOpencodePlugin,
  type OpencodePluginOutcome,
  removeOpencodePlugin,
} from "./opencode-plugin-file.js";
import { loopbackPort } from "./opencode-plugin-read.js";
import { ConfigRefusalError, PathRejectedError } from "./path-safety.js";

/** The leak-safe result for an apply that threw; the detail goes to the log. */
export function applyFailure(id: string, configPath: string, err: unknown): ApplyItemResult {
  if (err instanceof PathRejectedError) {
    // err.message embeds the resolved realpath — keep it for the
    // server log but return a static client-facing message.
    console.error(`[Tandem] apply: ${id} → ${configPath} path-rejected:`, err.message);
    return {
      id,
      status: "error",
      code: ERROR_CODE_PATH_REJECTED,
      message: "Refused to operate on a symlinked, network, or out-of-tree config path",
    };
  }
  if (err instanceof ConfigRefusalError) {
    // The config was refused, not written — the user's file is exactly
    // as it was. `err.message` names the path and, for the size
    // refusal, the byte count, so it stays server-side: this route is
    // browser-reachable and `ApplyItemResult.message` is the leak-safe
    // field. The `reason` is the whole payload the wizard needs (#1801,
    // #1802) — without it every refusal renders as "couldn't write the
    // settings file — check it isn't open in another program", which is
    // both wrong and unactionable. It is already an
    // `ApplyItemErrorCode`, so it forwards directly; the user-facing
    // sentence is the wizard's `resultErrorText` to own, and the terse
    // message here matches every sibling `errorResult` above.
    console.error(`[Tandem] apply: ${id} → ${configPath} refused (${err.reason}):`, err.message);
    return {
      id,
      status: "error",
      code: err.reason,
      message: "Refused to rewrite the config — see server logs",
    };
  }
  // Node's ENOENT formatting embeds the offending path; echoing
  // err.message back to the client would leak filesystem layout.
  console.error(`[Tandem] apply: ${id} → ${configPath} failed:`, err);
  return {
    id,
    status: "error",
    code: ERROR_CODE_WRITE_FAILED,
    message: "Failed to apply config — see server logs",
  };
}

/** Write or remove OpenCode's entry for one wizard item. Throws on refusal. */
async function applyOpencodeItem(
  entry: { id: string; url: string },
  configPath: string,
  authToken: string | undefined,
  remove: boolean,
): Promise<ApplyItemResult> {
  if (remove) {
    // The plugin goes even when the user has to edit the config by hand.
    const plugin = await logged(entry.id, removeOpencodePlugin(configPath));
    await removeOpencodeTandemEntryOrThrow(configPath);
    if (plugin === null) throw new Error("the OpenCode plugin could not be deleted");
    return { id: entry.id, status: "applied" };
  }
  const { switchedOff } = await applyOpencodeConfig(configPath, { url: entry.url, authToken });
  if (switchedOff) return { id: entry.id, status: "applied", switchedOff };
  return { id: entry.id, status: "applied", wakePlugin: await addPlugin(entry, configPath) };
}

/** Add the plugin that wakes the user's own OpenCode. Its address is this
 * server's own; an entry that names another one gets no plugin. */
async function addPlugin(
  entry: { id: string; url: string },
  configPath: string,
): Promise<"installed" | "off" | "failed"> {
  const port = loopbackPort(getWakeEndpoint());
  if (port === null) {
    console.error(
      `[Tandem] apply: ${entry.id}: no OpenCode plugin, this server has no 127.0.0.1 wake address`,
    );
    return "failed";
  }
  if (loopbackPort(entry.url) !== port) {
    console.error(
      `[Tandem] apply: ${entry.id}: no OpenCode plugin, its entry names another address`,
    );
    return "failed";
  }
  const outcome = await logged(entry.id, installOpencodePlugin(configPath, port));
  if (outcome?.result === "off") return "off";
  return outcome === null || outcome.result === "left" ? "failed" : "installed";
}

/** What happened to the plugin, with any problem logged; null if the write failed. */
async function logged(
  id: string,
  work: Promise<OpencodePluginOutcome>,
): Promise<OpencodePluginOutcome | null> {
  try {
    const outcome = await work;
    if (outcome.result === "left") {
      console.error(`[Tandem] apply: ${id}: OpenCode plugin left as it was: ${outcome.reason}`);
    }
    return outcome;
  } catch (err) {
    console.error(`[Tandem] apply: ${id}: OpenCode plugin failed:`, err);
    return null;
  }
}

/** Write or remove Codex's entry for one wizard item. Throws on refusal. The
 * address is Tandem's standard one, never one the page or the saved record gave. */
async function applyCodexItem(
  id: string,
  configPath: string,
  remove: boolean,
): Promise<ApplyItemResult> {
  if (remove) {
    await removeCodexTandemEntry(configPath);
    return { id, status: "applied" };
  }
  const { entry } = await applyCodexConfig(configPath, TANDEM_MCP_ENDPOINT);
  return {
    id,
    status: "applied",
    ...(entry.disabled ? { switchedOff: true as const } : {}),
    ...(repliesHeld(entry) ? { repliesHeld: true as const } : {}),
  };
}

/**
 * Write or remove the entry of a client that is not Claude. Throws on refusal.
 *
 * Codex's entry lets Codex use Tandem's tools without asking, so it changes only
 * from Tandem's own window (`ownWindow`): a page on another port of this computer
 * passes the route's shared origin allowlist.
 */
export async function applyOtherClientItem(
  entry: OpenCodeIntegration | CodexIntegration,
  configPath: string,
  authToken: string | undefined,
  remove: boolean,
  ownWindow: boolean,
): Promise<ApplyItemResult> {
  if (entry.kind !== "codex") return applyOpencodeItem(entry, configPath, authToken, remove);
  if (ownWindow) return applyCodexItem(entry.id, configPath, remove);
  return {
    id: entry.id,
    status: "error",
    code: ERROR_CODE_OWN_WINDOW_ONLY,
    message: "Codex can only be connected or disconnected in Tandem's own window",
  };
}

/** The keychain entry a write needs. Codex's never holds a token, so a saved
 * reference must not make its write wait on the keychain. */
export function tokenSecretRefFor(entry: IntegrationConfig): string | undefined {
  return entry.kind === "codex" ? undefined : entry.tokenSecretRef;
}
