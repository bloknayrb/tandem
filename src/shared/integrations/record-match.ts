/**
 * Which saved `integrations.json` record a detected install stands for — the
 * wizard's merge rule (#2198), shared so the server's "Review setup" nudge
 * (#1610) matches records exactly as the wizard does.
 *
 *   - A detected install MATCHES a saved record of its kind by `configPath`
 *     (separator- and case-folded — Windows casing, older record forms), or,
 *     when there is exactly one record and one install of that kind, by kind
 *     alone (Apply itself collapses per kind).
 */

import type { ExistingMcpInstall, IntegrationConfig } from "./contract.js";

export function normalizeConfigPath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

export function recordConfigPath(record: IntegrationConfig): string | undefined {
  return "configPath" in record && typeof record.configPath === "string"
    ? record.configPath
    : undefined;
}

/** The saved record a detected install stands for, if any. */
export function matchRecord(
  install: ExistingMcpInstall,
  records: readonly IntegrationConfig[],
  installs: readonly ExistingMcpInstall[],
): IntegrationConfig | undefined {
  const kind = install.target.kind;
  const sameKind = records.filter((r) => r.kind === kind);
  const key = normalizeConfigPath(install.target.configPath);
  const exact = sameKind.find((r) => {
    const p = recordConfigPath(r);
    return p !== undefined && normalizeConfigPath(p) === key;
  });
  if (exact) return exact;
  const installsOfKind = installs.filter((i) => i.target.kind === kind);
  return sameKind.length === 1 && installsOfKind.length === 1 ? sameKind[0] : undefined;
}

/**
 * Whether a detected install is offered (and preselected) for connection:
 * readable on disk AND not locked by a failed `tandem` entry validation. The
 * wizard's `isSelectable`.
 */
export function isSelectableInstall(install: ExistingMcpInstall): boolean {
  const readable = install.status === "ok" || install.status === "missing";
  const failed =
    install.tandemValidation !== undefined && install.tandemValidation.status !== "valid";
  // Every write to a Codex file Tandem would not edit is refused, so none is offered.
  return readable && !failed && install.manualEditFile !== "config.toml";
}

/**
 * Each selectable install's saved record, one card per record: two installs
 * whose paths differ only by case would otherwise both claim it (and share an
 * id). The first claimant wins; the other is built from detection. The wizard
 * pre-fills from this and the server's "Review setup" list (#1610) reads it, so
 * the two agree on which install a record (and its `apply: "skip"`) belongs to.
 */
export function claimRecords(
  installs: readonly ExistingMcpInstall[],
  records: readonly IntegrationConfig[],
): Map<ExistingMcpInstall, IntegrationConfig | undefined> {
  const claimed = new Set<string>();
  const out = new Map<ExistingMcpInstall, IntegrationConfig | undefined>();
  for (const install of installs.filter(isSelectableInstall)) {
    let record = matchRecord(install, records, installs);
    if (record && claimed.has(record.id)) record = undefined;
    if (record) claimed.add(record.id);
    out.set(install, record);
  }
  return out;
}
