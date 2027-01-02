/**
 * The editor's side of a document's backups (#1086, ADR-057): list, restore,
 * acknowledge, and the wording each row and banner uses. Shared by the
 * Version history modal and the kept-edits banner.
 */

import {
  API_BACKUPS,
  API_BACKUPS_ACKNOWLEDGE,
  API_BACKUPS_RESTORE,
  API_DOCUMENT_COMPARE,
} from "../../shared/api-paths.js";
import { formatRelativeTime } from "../panels/annotation-card-helpers.js";
import { API_BASE } from "./fileUpload.js";

export interface BackupSnapshot {
  name: string;
  timestamp: string;
  size: number;
  /** `disk`: the file before an overwrite. `unsaved`: edits kept before something discarded them. Absent from an older server. */
  kind?: "disk" | "unsaved";
}

/** The kept edits the user has not been shown yet. */
export interface KeptNotice {
  /** When the newest of them was taken. */
  timestamp: string;
  /** Every such snapshot, newest first: what Dismiss acknowledges. */
  names: string[];
}

export interface BackupListing {
  backups: BackupSnapshot[];
  keptNotice: KeptNotice | null;
}

export type ListResult =
  | { ok: true; listing: BackupListing }
  /** `unreadable`: a 200 whose body is not a listing — never read as "no backups". */
  | { ok: false; reason: "http" | "unreadable" | "network"; message?: string };

/** `GET /api/backups` for one document. */
export async function listBackups(documentId: string): Promise<ListResult> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${API_BACKUPS}?documentId=${encodeURIComponent(documentId)}`);
  } catch {
    return { ok: false, reason: "network" };
  }
  const body = (await res.json().catch(() => null)) as {
    message?: unknown;
    data?: { backups?: unknown; keptNotice?: unknown };
  } | null;
  if (!res.ok) {
    return {
      ok: false,
      reason: "http",
      message: typeof body?.message === "string" ? body.message : res.statusText,
    };
  }
  const backups = body?.data?.backups;
  if (!Array.isArray(backups)) return { ok: false, reason: "unreadable" };
  const keptNotice = parseKeptNotice(body?.data?.keptNotice);
  return { ok: true, listing: { backups: backups as BackupSnapshot[], keptNotice } };
}

function parseKeptNotice(raw: unknown): KeptNotice | null {
  if (raw === null || typeof raw !== "object") return null;
  const n = raw as Record<string, unknown>;
  if (typeof n.timestamp !== "string" || !Array.isArray(n.names)) return null;
  const names = n.names.filter((x): x is string => typeof x === "string");
  return names.length > 0 ? { timestamp: n.timestamp, names } : null;
}

/** The editor routes' "the unsaved edits could not be kept, so nothing changed" answer (ADR-057). */
export function isBackupFailedResponse(status: number, body: unknown): boolean {
  return status === 409 && (body as { error?: unknown } | null)?.error === "BACKUP_FAILED";
}

export type RestoreResult =
  /** `note`: what is left to do, from the server; for a `.pmd`, which a restore does not write. */
  | { ok: true; editsKept: boolean; note?: string; noticeId?: string }
  /** `backup-failed`: the unsaved edits could not be kept, so nothing was restored. */
  | { ok: false; reason: "backup-failed" | "http" | "network"; message?: string };

/** `POST /api/backups/restore`. Keeps the unsaved edits first unless `discardUnsavedEdits`. */
export async function restoreBackup(
  documentId: string,
  backup: string,
  discardUnsavedEdits = false,
): Promise<RestoreResult> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${API_BACKUPS_RESTORE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        documentId,
        backup,
        ...(discardUnsavedEdits ? { discardUnsavedEdits: true } : {}),
      }),
    });
  } catch {
    return { ok: false, reason: "network" };
  }
  const body = (await res.json().catch(() => null)) as {
    error?: unknown;
    message?: unknown;
    data?: RestoredData;
  } | null;
  if (isBackupFailedResponse(res.status, body)) {
    return {
      ok: false,
      reason: "backup-failed",
      message: typeof body?.message === "string" ? body.message : undefined,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      reason: "http",
      message: typeof body?.message === "string" ? body.message : res.statusText,
    };
  }
  return restoredAs(body?.data ?? {});
}

interface RestoredData {
  unsavedEditsKept?: unknown;
  note?: unknown;
  noticeId?: unknown;
}

function restoredAs(data: RestoredData): RestoreResult {
  const { note, noticeId } = data;
  return {
    ok: true,
    editsKept: data.unsavedEditsKept != null,
    ...(typeof note === "string" ? { note } : {}),
    ...(typeof noticeId === "string" ? { noticeId } : {}),
  };
}

/** `POST /api/backups/acknowledge`. Resolves true when the server recorded it. */
export async function acknowledgeKeptEdits(documentId: string, names: string[]): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}${API_BACKUPS_ACKNOWLEDGE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, backups: names }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** How a row names what a backup holds. */
export function backupKindLabel(b: Pick<BackupSnapshot, "kind">): string {
  return b.kind === "unsaved" ? "Your unsaved edits" : "File on disk";
}

/** A backup's time as the user's locale shows it; the raw string when unparseable. */
export function formatBackupTimestamp(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/**
 * "just now", "5m ago", "3h ago" (the annotation cards' wording) within a day;
 * the full date and time after, so two backups from the same day never read
 * alike.
 */
export function formatBackupAge(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return now - t < 24 * 60 * 60 * 1000 ? formatRelativeTime(t, now) : formatBackupTimestamp(iso);
}

/** A size for a row: bytes under 1 KB, else KB or MB with one decimal. */
export function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface Comparison {
  /** The document as the next save would write it. */
  current: string;
  /** The other version's text. */
  other: string;
  otherLabel: "disk" | "unsaved" | "disk-backup";
  /** One side or both were cut at the server's cap. */
  truncated: boolean;
  /** The document's format; for `md` the document's side is re-serialized Markdown. */
  format?: string;
  /** A `.pmd` on disk in a form Tandem can't save into (line endings, a BOM, no end marker). */
  diskUnsafe?: boolean;
}

/** `final`: asking again won't help, unless the `file` itself is changed, or in this `window` at all. */
export type CompareResult =
  | { ok: true; comparison: Comparison }
  | { ok: false; message: string; final?: "file" | "window" };

/** How the compare view's legend names the other version. */
export function comparisonLabel(label: Comparison["otherLabel"]): string {
  return label === "disk"
    ? "The file on disk"
    : label === "unsaved"
      ? "Your unsaved edits (backup)"
      : "The file on disk (backup)";
}

/** Past the server's own limits on a comparison: a 20 s read, a 10 s wait for its turn, 25 s of work. */
export const COMPARE_TIMEOUT_MS = 60_000;

/** Run `request`, stopped by `signal` or by the time limit. */
async function withinCompareLimit<T>(
  signal: AbortSignal | undefined,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T } | { late: boolean }> {
  // Not `AbortSignal.timeout`/`any`: older Safari, which the npm install still runs in, lacks them.
  const abort = new AbortController();
  const stop = () => abort.abort();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    stop();
  }, COMPARE_TIMEOUT_MS);
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop);
  try {
    const value = await request(abort.signal);
    // Stopped while the answer was still arriving: what there is of it is no answer.
    return abort.signal.aborted ? { late } : { value };
  } catch {
    return { late };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * `GET /api/document/compare`: the document now against the file on disk
 * (`"disk"`) or a backup by name. `signal` stops one nobody will look at.
 */
export async function compareDocument(
  documentId: string,
  against: string,
  signal?: AbortSignal,
): Promise<CompareResult> {
  const url = `${API_BASE}${API_DOCUMENT_COMPARE}?documentId=${encodeURIComponent(documentId)}&against=${encodeURIComponent(against)}`;
  const answer = await withinCompareLimit(signal, async (signal) => {
    const res = await fetch(url, { signal });
    return { status: res.status, ok: res.ok, body: await res.json().catch(() => null) };
  });
  if ("late" in answer) {
    return {
      ok: false,
      message: answer.late
        ? "Tandem is taking too long to read the file."
        : "Couldn't reach Tandem.",
    };
  }
  const { status, ok, body } = answer.value;
  return (ok ? readComparison(body?.data) : null) ?? compareFailure(status, body?.message);
}

function compareFailure(status: number, message: unknown): CompareResult {
  return {
    ok: false,
    message: typeof message === "string" ? message : "Couldn't compare these versions.",
    // The server's word on the file or on this window, not on this moment.
    ...(status === 413 || status === 422 ? { final: "file" } : {}),
    ...(status === 403 ? { final: "window" } : {}),
  };
}

function readComparison(d: Partial<Comparison> | undefined): CompareResult | null {
  if (
    typeof d?.current !== "string" ||
    typeof d.other !== "string" ||
    (d.otherLabel !== "disk" && d.otherLabel !== "unsaved" && d.otherLabel !== "disk-backup")
  ) {
    return null;
  }
  return {
    ok: true,
    comparison: {
      current: d.current,
      other: d.other,
      otherLabel: d.otherLabel,
      truncated: d.truncated === true,
      ...(typeof d.format === "string" ? { format: d.format } : {}),
      ...(d.diskUnsafe === true ? { diskUnsafe: true } : {}),
    },
  };
}
