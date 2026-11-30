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
import { claimRecords } from "../../shared/integrations/record-match.js";
import { isReapplyStale } from "../../shared/integrations/stale-entry.js";
import type { DetectedTarget } from "./apply.js";
import { type ExistingMcpInstall, hasExistingTandemEntry } from "./existing-config.js";
import type { IntegrationConfig } from "./schema.js";

/**
 * - `pending`: the sweep has not settled; name nothing yet.
 * - `ready`: it ran (or failed): the entries on disk are what the client sees.
 * - `off`: a read-only process (another instance holds the store lock). It ran
 *   no sweep and no bridge probe, and the lock holder may still be migrating,
 *   so it names nothing — ever, for this process.
 */
export type StaleEntryCheckState = "pending" | "ready" | "off";

let state: StaleEntryCheckState = "pending";

/**
 * The longest the check stays `pending`, from module load (about boot): a
 * sweep that never settles, or a boot that never ran it (its import failed),
 * must not leave every client polling for nothing for the whole process. A
 * sweep that settles later still makes it `ready`.
 */
export const PENDING_LIMIT_MS = 5 * 60_000;
setTimeout(() => {
  if (state === "pending") state = "off";
}, PENDING_LIMIT_MS).unref?.();

export function staleEntryCheckState(): StaleEntryCheckState {
  return state;
}

function testSeam(): void {
  if (process.env.VITEST !== "true") throw new Error("test seam");
}

/** Test seam. Production marks it only through {@link runBootSweep}. */
export function markBootSweepSettled(): void {
  testSeam();
  state = "ready";
}

export function _resetBootSweepForTests(): void {
  testSeam();
  state = "pending";
}

/**
 * The boot sweep, as `src/server/index.ts` runs it: skipped for a read-only
 * store (the check is then `off`), and `ready` however a run ends. A failure
 * still propagates, for the caller's non-fatal log.
 */
export async function runBootSweep(readOnly: boolean): Promise<void> {
  if (readOnly) {
    state = "off";
    return;
  }
  try {
    const { refreshAllMcpEntryBinaries } = await import("./apply.js");
    await refreshAllMcpEntryBinaries();
  } finally {
    state = "ready";
  }
}

/**
 * The distinct clients holding an entry a re-apply would bring up to date.
 * `check` is the state read ONCE, before the configs were read: a sweep that
 * settles during the read must not let that read through (it may hold the very
 * entry the sweep just migrated). A client whose saved record is
 * `apply: "skip"` (the user unticked it) is left out, the record found exactly
 * as the wizard finds it (`claimRecords`): Apply would not touch it.
 */
export function staleEntryClients(
  installs: readonly ExistingMcpInstall[],
  records: readonly IntegrationConfig[],
  check: StaleEntryCheckState,
): DetectedTarget["kind"][] {
  if (check !== "ready") return [];
  const claims = claimRecords(installs, records);
  const named = installs.filter((i) => isReapplyStale(i) && claims.get(i)?.apply !== "skip");
  return [...new Set(named.map((i) => i.target.kind))];
}

/**
 * `GET /api/integrations/existing`'s installs, with the currency fields left
 * out unless the check (read before the configs, as above) was `ready`, so the
 * wizard's cards and the toast read the same gate.
 */
export function currencyWhenSettled(
  installs: ExistingMcpInstall[],
  check: StaleEntryCheckState,
): ExistingMcpInstall[] {
  if (check === "ready") return installs;
  return installs.map(({ tandemCurrency: _t, channelCurrency: _c, ...rest }) => rest);
}

/**
 * The first-run route's answer outside the walkthrough: is the wizard `needed`
 * (nothing saved and no Tandem entry on disk), and the "Review setup" list.
 * The check is read once, BEFORE the configs; while it is not `ready` the list
 * is empty, and `pending` is reported whenever the wizard is not `needed` (a
 * `needed` wizard opens instead). With something saved, no client config is
 * read until the check is ready, so such a re-check costs one small
 * `integrations.json` read. With nothing saved, each re-check parses the client
 * configs again (whether the wizard is `needed` depends on them). The cost is
 * per tab, per server: up to nine re-checks, plus the full fetches the app
 * already makes.
 */
export async function readSetupState(
  readSaved: () => Promise<{ integrations: IntegrationConfig[] }>,
  readExisting: () => Promise<ExistingMcpInstall[]>,
): Promise<{
  needed: boolean;
  staleEntryClients: DetectedTarget["kind"][];
  staleEntryCheckPending: boolean;
}> {
  const check = state;
  // Ready: read both at once (Promise.all, so neither rejection goes unhandled).
  // Pending: the configs are read only when nothing is saved.
  const [{ integrations }, ready] = await Promise.all([
    readSaved(),
    check === "ready" ? readExisting() : null,
  ]);
  const saved = integrations.length > 0;
  const installs = ready ?? (saved ? [] : await readExisting());
  const needed = !saved && !hasExistingTandemEntry(installs);
  const clients = needed ? [] : staleEntryClients(installs, integrations, check);
  return {
    needed,
    staleEntryClients: clients,
    staleEntryCheckPending: !needed && check === "pending",
  };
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
