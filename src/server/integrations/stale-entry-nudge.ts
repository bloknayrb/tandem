/**
 * The server half of #1610's one-time "Review setup" nudge: which clients hold
 * a valid Tandem entry an older version wrote, for `GET
 * /api/integrations/first-run-needed`, and the boot sweep's "settled" mark that
 * gates it.
 *
 * Why the gate: HTTP MCP binds before the boot sweep (`refreshAllMcpEntryBinaries`)
 * runs, and that sweep can migrate the very entry a client would be told about
 * (up to about a minute on Windows). Until it settles the route answers
 * `staleEntryCheckPending: true` and names nothing; the client asks again a
 * bounded number of times (`useFirstRunNeeded.svelte.ts`).
 *
 * Everything that leaves here is enum-only: the currency results are the
 * evaluator's literals, and {@link scrubCurrency} rebuilds them field by field
 * for a non-loopback caller rather than trusting the shape it was handed.
 */

import type { EntryCurrency, StaleEntryField } from "../../shared/integrations/entry-currency.js";
import type { DetectedTarget } from "./apply.js";
import type { ExistingMcpInstall } from "./existing-config.js";

let settled = false;

/** Has this process's boot sweep finished (run, failed, or skipped)? */
export function bootSweepSettled(): boolean {
  return settled;
}

/** Test seam. Production marks it only through {@link runBootSweep}. */
export function markBootSweepSettled(): void {
  settled = true;
}

export function _resetBootSweepForTests(): void {
  settled = false;
}

/**
 * The boot sweep, as `src/server/index.ts` runs it: skipped for a read-only
 * store (another instance holds the lock), and marked settled however it ends.
 * A failure still propagates, for the caller's non-fatal log.
 */
export async function runBootSweep(readOnly: boolean): Promise<void> {
  try {
    if (!readOnly) {
      const { refreshAllMcpEntryBinaries } = await import("./apply.js");
      await refreshAllMcpEntryBinaries();
    }
  } finally {
    settled = true;
  }
}

const isStale = (c: EntryCurrency | undefined): boolean => c?.kind === "stale";

/**
 * The distinct clients holding an entry a re-apply would bring up to date.
 * Only a VALID entry counts: an invalid one is what the wizard pre-sets to
 * `apply: "skip"`, so the nudge would offer a rewrite that never happens.
 * A Claude Code npx entry never counts (#1610 review H2): Tandem never wrote
 * npx for Claude Code, so replacing it is adopting a foreign entry, which only
 * `tandem doctor` reports.
 */
export function staleEntryClients(
  installs: readonly ExistingMcpInstall[],
): DetectedTarget["kind"][] {
  const kinds = new Set<DetectedTarget["kind"]>();
  for (const i of installs) {
    const foreignNpx = i.target.kind === "claude-code" && i.tandemEntry?.command === "npx";
    const tandem =
      !foreignNpx && isStale(i.tandemCurrency) && i.tandemValidation?.status === "valid";
    const channel = isStale(i.channelCurrency) && i.channelValidation?.status === "valid";
    if (tandem || channel) kinds.add(i.target.kind);
  }
  return [...kinds];
}

const STALE_FIELDS: readonly StaleEntryField[] = ["transport", "npx-version"];

/**
 * A currency value rebuilt from literals for a non-loopback caller (#1610
 * review L2). The reader only ever produces these literals; this makes that a
 * property of the response rather than of the reader.
 */
export function scrubCurrency(c: EntryCurrency): EntryCurrency {
  if (c.kind === "current") return { kind: "current" };
  if (c.kind !== "stale" || !Array.isArray(c.fields)) return { kind: "not-ours" };
  return { kind: "stale", fields: STALE_FIELDS.filter((f) => c.fields.includes(f)) };
}
