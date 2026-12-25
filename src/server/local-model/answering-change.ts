/**
 * What a write to the saved models means for the model that answers chat
 * (#2404, #1123). Pure, and split out of `collaborator.ts`, which decides from
 * it whether the user is told, and re-exports it.
 */

import { autoDefaultFor } from "../../shared/models/auto-default.js";
import type { ModelsFile } from "../../shared/models/contract.js";
import type { ModelsChangeSource, ModelsFileChange } from "../models/registry.js";

/**
 * Did this write add the entry, edit it, or make it the default? The route
 * receives a whole replacement file, not an intent, so it is decided by
 * comparing the file before and after. Both are the store's canonical form.
 *
 * `countDefault: false` leaves out only the last half, "made it the default":
 * used when the write's default was set by the client's automatic-default rule
 * (`autoDefaultHonoured`), so that marking does not by itself read as the
 * user choosing the entry. An added, removed or edited entry still counts.
 */
export function entryTouchedByWrite(
  change: ModelsFileChange,
  entryId: string,
  countDefault = true,
): boolean {
  const before = change.before.models.find((m) => m.id === entryId);
  const after = change.after.models.find((m) => m.id === entryId);
  if (!before || !after) return true;
  if (JSON.stringify(before) !== JSON.stringify(after)) return true;
  if (!countDefault) return false;
  return change.after.defaultModelId === entryId && change.before.defaultModelId !== entryId;
}

/**
 * Is this write's automatic-default marker honoured (#1123)? The marker
 * (`autoDefaultId`, sent by the Models store when its automatic-default rule
 * marked the default) is honoured only when all of these hold, judged on the
 * registry before and after the write, both read under the write lock:
 *  - the write came from Tandem's own window (never the allowance);
 *  - the marker names the default the write left;
 *  - the write did not replace a live default: there was none before, or this
 *    write removed its entry (with a default surviving, the rule never fires;
 *    the cache never holds a default naming no entry);
 *  - the rule itself, given the written entries and no default, picks exactly
 *    the marked entry: it is the one enabled local entry.
 * Otherwise the marker is ignored, and the write is judged exactly as it
 * would be without it. Pure: it reads `before` and `after` and changes
 * neither (`after` is the live cache).
 */
export function autoDefaultHonoured(
  before: ModelsFile,
  after: ModelsFile,
  source: ModelsChangeSource,
  autoDefaultId: string | undefined,
): boolean {
  if (source !== "own-window") return false;
  if (typeof autoDefaultId !== "string") return false;
  if (autoDefaultId !== after.defaultModelId) return false;
  const priorDefault = before.defaultModelId;
  if (priorDefault !== null && after.models.some((m) => m.id === priorDefault)) return false;
  return autoDefaultFor(after.models, null) === autoDefaultId;
}
