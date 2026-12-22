import type { ApplyItemResult } from "../../shared/integrations/contract.js";

/** Plain-language sentence for a failed apply result. Falls back to the
 *  server message, which is validated leak-safe (contract.ts). */
export function resultErrorText(result: ApplyItemResult): string {
  switch (result.code) {
    case "WRITE_FAILED":
      return "Couldn't write the settings file — check it isn't open in another program, then try again.";
    case "SECRET_MISSING":
      return "The access token wasn't found — re-enter it under Advanced and try again.";
    case "TARGET_NOT_DETECTED":
      return "This assistant's settings file couldn't be found anymore — it may have moved.";
    case "PATH_REJECTED":
      return "The settings file is in an unexpected location, so Tandem left it alone for safety.";
    case "CONFIG_TOO_LARGE":
      // Deliberately no `tandem doctor` pointer: doctor has no size check, so
      // it would report this file as `ok` and send the user in a circle.
      return "This settings file is too large for Tandem to rewrite safely, so Tandem left it alone.";
    case "CONFIG_MALFORMED":
      // No backup path to offer: since #1802 Tandem refuses rather than
      // copying-then-replacing, so the original file IS the recovery target.
      //
      // "usable JSON", not "valid JSON": the same code also covers a file that
      // parses fine and holds an array, a string or `null` where the object
      // should be, and calling that invalid JSON sends the user looking for a
      // syntax error there is none of.
      return "This settings file isn't usable — it must be a JSON object. Tandem left it untouched, so fix or restore the file, then try again.";
    case "CONFIG_MANUAL_EDIT":
      return "Tandem won't edit this OpenCode settings file: its comments would be lost, or its Tandem entry is in opencode.jsonc. Run “tandem setup --apply --target=opencode” in a terminal to see what to change.";
    case "CONFIG_MANUAL_REMOVE":
      return "Tandem is still connected to OpenCode. Tandem won't edit this settings file, so open opencode.json and opencode.jsonc in OpenCode's settings folder and delete the “tandem” entry under “mcp”.";
    case "OTHER_MCP_NOT_APPLICABLE":
      return "Tandem can't auto-configure this app — connect it manually from that app's settings.";
    default:
      return result.message ?? "Something went wrong applying this one.";
  }
}
