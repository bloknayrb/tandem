/** Counting what changes on the way into a new `.pmd` (`shared/pmd/copy.ts` says what is counted). */
import type { ChangeKind, CopyReport } from "../../../../shared/pmd/copy.js";

export function newReport(): CopyReport {
  return { title: "", changes: {}, properties: [], boxes: 0, pictures: { packed: 0, left: [] } };
}

export function count(report: CopyReport, kind: ChangeKind, by = 1): void {
  if (by > 0) report.changes[kind] = (report.changes[kind] ?? 0) + by;
}
