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
