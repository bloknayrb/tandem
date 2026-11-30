/**
 * Does a detected install hold an entry a re-apply would bring up to date
 * (#1610)? The ONE rule for the server's `staleEntryClients` (the "Review
 * setup" toast) and the wizard card's status line. Both also read the same
 * gate: `/api/integrations/existing` leaves the currency out until the boot
 * sweep has settled, as first-run-needed names nothing until then. What can
 * still differ is deliberate: the server leaves out a client saved as
 * `apply: "skip"`, and the card shows its stale line only while ticked
 * (`cardReadsStale`), so neither promises an update Apply would not make.
 *
 * - Only a VALID entry counts: an invalid one is what the wizard pre-sets to
 *   `apply: "skip"`, so naming it would offer a rewrite that never happens.
 * - A Claude Code npx `tandem` entry never counts (#1610 review H2): Tandem
 *   never wrote npx for Claude Code, so replacing it is adopting a foreign
 *   entry, which only `tandem doctor` reports.
 * - Either entry counts, `tandem` or `tandem-channel`, but a channel entry only
 *   beside a present, valid `tandem` entry (fourth cloud review): that is what
 *   makes the card one Apply ticks.
 */

import type { ExistingMcpInstall } from "./contract.js";

export function isReapplyStale(i: ExistingMcpInstall): boolean {
  // Everything below hangs off a valid `tandem` entry Tandem wrote: without
  // one the card is locked (invalid) or unticked (missing), so Apply would
  // not touch the install, its channel entry included.
  if (i.target.kind === "claude-code" && i.tandemEntry?.command === "npx") return false;
  if (i.tandemEntry === undefined || i.tandemValidation?.status !== "valid") return false;
  if (i.tandemCurrency?.kind === "stale") return true;
  return i.channelCurrency?.kind === "stale" && i.channelValidation?.status === "valid";
}
