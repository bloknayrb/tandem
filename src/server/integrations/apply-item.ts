/** One item of `POST /api/integrations/apply`: OpenCode's write, and any failure. */

import {
  type ApplyItemResult,
  ERROR_CODE_PATH_REJECTED,
  ERROR_CODE_WRITE_FAILED,
} from "../../shared/integrations/contract.js";
import { applyOpencodeConfig, removeOpencodeTandemEntryOrThrow } from "./opencode-config.js";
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
export async function applyOpencodeItem(
  entry: { id: string; url: string },
  configPath: string,
  authToken: string | undefined,
  remove: boolean,
): Promise<ApplyItemResult> {
  if (remove) {
    await removeOpencodeTandemEntryOrThrow(configPath);
    return { id: entry.id, status: "applied" };
  }
  const { switchedOff } = await applyOpencodeConfig(configPath, { url: entry.url, authToken });
  return { id: entry.id, status: "applied", ...(switchedOff ? { switchedOff } : {}) };
}
