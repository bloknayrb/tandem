import type { LauncherSettingsPatch } from "./contract.js";

/** An Off that stopped Claude but could not be saved (#2195). */
export const OFF_NOT_SAVED_MESSAGE =
  "Tandem's Claude is off now, but Tandem couldn't save that, so it may start again the next time Tandem starts.";

/** The safety check came back on for this run but that could not be saved. */
export const CHECK_NOT_SAVED_MESSAGE =
  "Claude's changes are checked again now, but Tandem couldn't save that, so checking may be skipped the next time Tandem starts.";

/**
 * What to say when a save failed but the patch took effect anyway, or null.
 * The supervisor stops Claude for an Off, and puts the safety check back, even
 * when the save fails, so the answer is "off now, not saved", never "couldn't
 * turn off". One patch can do both.
 */
export function appliedUnsavedMessage(patch: LauncherSettingsPatch): string | null {
  const said: string[] = [];
  if (patch.startMode === "off") said.push(OFF_NOT_SAVED_MESSAGE);
  if (patch.skipSafetyCheck === false) said.push(CHECK_NOT_SAVED_MESSAGE);
  return said.length > 0 ? said.join(" ") : null;
}
