/**
 * The scan-reporting half of doctor's `annotation-store` check, split out of
 * `doctor.ts` (which sits at its file-size ceiling). `doctor.ts` keeps the
 * app-data resolution in front of it and the store-lock report behind it.
 *
 * **Archive file names are listed only when the caller asks (#1980).** The
 * parked, quarantined and partial archives may hold the user's private notes
 * (ADR-027), so their names go to `tandem doctor` in the user's own terminal
 * and stay off the MCP and HTTP surfaces. The switch is `listArchivePaths`,
 * which only `runDoctorCli`
 * sets: `tandem_diagnostics` and `/api/diagnostics` call `runDoctor` without
 * it, so they fail closed — no `details`, no `data.archives`, no archive name
 * in a message or fix — rather than relying on a filter to strip them later.
 */

import { join } from "node:path";
import {
  ANNOTATION_SCAN_MAX_FILE_BYTES,
  ANNOTATION_SCAN_MAX_FILES,
  ANNOTATION_SCAN_MAX_TOTAL_BYTES,
  type ArchiveKindListing,
  scanAnnotationStore,
} from "./annotation-store-scan.js";

/** The slice of doctor's `Recorder` this module writes through. */
interface DoctorSink {
  pass(msg: string, fix?: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fix?: string, fields?: Record<string, unknown>, details?: string[]): void;
  fail(msg: string, fix?: string, fields?: Record<string, unknown>): void;
}

/** The fix both app-data path refusals emit. */
export const UNSAFE_APP_DATA_FIX =
  "Tandem refuses network and extended-length paths because reading one can leak a " +
  "Windows credential hash. Point TANDEM_APP_DATA_DIR (or your local app-data location) " +
  "at a local drive.";

/** The manual recovery procedure. `tests/docs/annotation-archive-recovery-claims.test.ts` pins its anchor. */
export const ANNOTATION_RECOVERY_DOC_URL =
  "https://github.com/bloknayrb/tandem/blob/master/docs/troubleshooting.md#recovering-annotations-tandem-set-aside";

/** ADR-027: doctor never opens these files, and neither should an assistant. */
const PRIVATE_NOTES =
  "They may hold your private notes: open them yourself, and do not ask an AI assistant to read them.";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * One line per listed archive, naming the live file it belongs to, plus a
 * tail for what was capped or not printable. Pure.
 */
function archiveDetailLines(dir: string, kind: ArchiveKindListing, total: number): string[] {
  const lines = kind.entries.map(
    (e) =>
      `${join(dir, e.name)} — belongs to ${join(dir, e.liveName)} (${e.liveExists ? "present" : "not present"})`,
  );
  const more = total - kind.entries.length - kind.unrecognised;
  if (more > 0) lines.push(`…and ${more} more in ${dir}`);
  if (kind.unrecognised > 0) {
    lines.push(`${kind.unrecognised} more file(s) of an unrecognised name in ${dir}, not listed`);
  }
  return lines;
}

/**
 * What one archive warn carries: listed in the CLI, a pointer elsewhere. The
 * pointer is read by the user (Copy Diagnostics) and by an agent
 * (`tandem_diagnostics`) alike, so it is worded as the user's step: an agent
 * with a shell that ran `tandem doctor` itself would read the names this gate
 * keeps from it. Desktop-only users have no `tandem` command, hence the folder.
 */
function archiveReport(
  dir: string,
  kind: ArchiveKindListing,
  total: number,
  listArchivePaths: boolean,
): { where: string; details?: string[]; data: { archives?: unknown[] } } {
  if (!listArchivePaths) {
    return {
      data: {},
      where:
        "Archive file names are not listed to MCP or the diagnostics route. To see each file " +
        "and the live file it belongs to, the user runs `tandem doctor` in their own terminal " +
        `(npm install), or opens ${dir} in a file manager (desktop app); an AI assistant should ` +
        "not run it for them.",
    };
  }
  return {
    where:
      kind.entries.length > 0
        ? "The files Tandem can name are listed with this warning, each beside the live file it belongs to."
        : `None of them has a name of the shape Tandem writes, so none is listed; open ${dir} to see them.`,
    details: archiveDetailLines(dir, kind, total),
    data: {
      archives: kind.entries.map((e) => ({
        path: join(dir, e.name),
        livePath: join(dir, e.liveName),
        liveExists: e.liveExists,
      })),
    },
  };
}

type ScannedStore = Extract<Awaited<ReturnType<typeof scanAnnotationStore>>, { kind: "scanned" }>;

const HOW_TO = `See ${ANNOTATION_RECOVERY_DOC_URL} for the manual recovery steps. ${PRIVATE_NOTES}`;

function reportPartialCopies(
  r: DoctorSink,
  dir: string,
  scan: ScannedStore,
  listArchivePaths: boolean,
): void {
  // #1791(a): a partial load keeps the readable rows and parks the rest in a
  // `.partial.<hex>` copy. The active count goes to zero at the next write, so
  // the copies are the durable evidence and either one is enough to warn.
  if (scan.partialActive > 0 || scan.partialCopies > 0) {
    const a = archiveReport(dir, scan.archives.partialCopies, scan.partialCopies, listArchivePaths);
    r.warn(
      `${scan.partialActive} annotation file(s) hold rows this build cannot read; ${scan.partialCopies} .partial copy(ies) in ${dir}`,
      `Written by a newer Tandem. The readable annotations load; the rest are dropped from the active file on its next write and survive only in the .partial.<hex> copy beside it, a full copy of the file taken before the rows were dropped. Update Tandem before editing those documents. Keep the copy; the rows only it holds are readable only by a newer Tandem, so merge them by hand after updating. ${a.where} ${HOW_TO}`,
      {
        partialActive: scan.partialActive,
        partialCopies: scan.partialCopies,
        dir,
        ...a.data,
      },
      a.details,
    );
  }
}

/** The quarantine and `.future` warns, which close the scan's report. */
function reportSetAsideFiles(
  r: DoctorSink,
  dir: string,
  scan: ScannedStore,
  listArchivePaths: boolean,
): void {
  if (scan.quarantined > 0) {
    const a = archiveReport(dir, scan.archives.quarantined, scan.quarantined, listArchivePaths);
    r.warn(
      `${scan.quarantined} quarantined annotation file(s) in ${dir}`,
      `Kept indefinitely: nothing deletes them, so delete one only after inspecting it. Files are in ${dir} as <hash>.json.corrupt.<ts>. Tandem never reads them back. Recover from one only by following the recovery steps (link at the end): copying rows across without them can bring back annotations you deleted or turn a private note into a comment Claude can read. ${a.where} ${HOW_TO}`,
      { corruptCount: scan.quarantined, dir, ...a.data },
      a.details,
    );
  }

  // `<hash>.json.future` files were parked by a NEWER Tandem than the one
  // running now. The previous check matched neither `.json` nor `.corrupt.`,
  // so a downgraded install saw no evidence its annotations had stopped
  // loading.
  if (scan.parkedFuture > 0) {
    const a = archiveReport(dir, scan.archives.parkedFuture, scan.parkedFuture, listArchivePaths);
    r.warn(
      `${scan.parkedFuture} annotation file(s) parked as .future in ${dir}`,
      `Written by a newer Tandem and renamed aside in ${dir} to <hash>.json.future (older parks are archived as <hash>.json.future.<ts>-<hex>), so this build does not load them; it reads <hash>.json. They are never deleted. Do not overwrite <hash>.json, which may hold annotations made since the park, and do not merge rows from a .future file by hand: this build cannot read them. Update Tandem first, then follow the recovery steps; you can COPY a .future file under a new name to inspect it. ${a.where} ${HOW_TO}`,
      { parkedFuture: scan.parkedFuture, dir, ...a.data },
      a.details,
    );
  }
}

/**
 * Scan the store at `dir` and record what it found. Returns whether the caller
 * should go on to report the store lock — never after `unsafe-path`, `absent`
 * or `unreadable-dir`, which is the behaviour this was extracted with.
 */
export async function reportAnnotationStoreScan(
  r: DoctorSink,
  dir: string,
  listArchivePaths: boolean,
): Promise<boolean> {
  const scan = await scanAnnotationStore(dir);

  if (scan.kind === "unsafe-path") {
    r.fail(
      `Annotation store dir is a network or extended-length path; refusing to read it: ${scan.reason}`,
      UNSAFE_APP_DATA_FIX,
      { dir, unsafePath: true },
    );
    return false;
  }

  if (scan.kind === "absent") {
    r.pass(`Annotation store dir not yet created (${dir}) — first open will create it`, undefined, {
      dir,
      docCount: 0,
      totalBytes: 0,
      corruptCount: 0,
      exists: false,
    });
    return false;
  }

  if (scan.kind === "unreadable-dir") {
    r.fail(`Annotation store dir unreadable: ${scan.error}`, `Check permissions on ${dir}`);
    return false;
  }

  const summary = `Annotation store: ${scan.docCount} doc(s), ${formatBytes(scan.totalBytes)} total`;
  const summaryData = {
    dir,
    docCount: scan.docCount,
    examined: scan.examined,
    totalBytes: scan.totalBytes,
    corruptCount: scan.quarantined,
    unreadableActive: scan.unreadableActive,
    // The only honest account of `examined < docCount` on a complete scan.
    // Benign, so it does not warn — but leaving it out of the data bag is what
    // made the vanished file untraceable in the first place.
    vanished: scan.vanished,
    scan: scan.scan,
  };
  // The headline itself carries the verdict. A `warn` line elsewhere in the
  // report does not undo a `pass` an operator reads as the summary — and an
  // INCOMPLETE scan degrades it too, because `docCount` is then a number the
  // check did not validate. Passing on a partial scan is the same lie as the
  // filename-only corrupt count, one level up.
  if (scan.unreadableActive > 0) {
    r.warn(
      `${summary} — ${scan.unreadableActive} of ${scan.examined} examined file(s) could not be read or did not validate`,
      "Those annotations will not load. Inspect the named files; Tandem quarantines a file it fails to parse at startup.",
      { ...summaryData, unreadableSample: scan.unreadableSample },
    );
  } else if (scan.scan === "incomplete") {
    r.warn(`${summary} — only ${scan.examined} of them examined`, undefined, summaryData);
  } else {
    r.pass(summary, undefined, summaryData);
  }

  if (scan.scan === "incomplete") {
    const cap =
      scan.limit === "files"
        ? `${ANNOTATION_SCAN_MAX_FILES} file(s)`
        : `${formatBytes(ANNOTATION_SCAN_MAX_TOTAL_BYTES)} read in total`;
    r.warn(
      `Annotation store scan stopped after ${scan.examined} of ${scan.docCount} file(s) at the ${scan.limit} limit — this report covers only what was examined`,
      `The scan is bounded at ${cap} so a diagnostics request cannot stall the server.`,
      { scan: "incomplete", limit: scan.limit, examined: scan.examined, docCount: scan.docCount },
    );
  }

  if (scan.oversize > 0) {
    r.warn(
      `${scan.oversize} annotation file(s) exceed ${formatBytes(ANNOTATION_SCAN_MAX_FILE_BYTES)} and were not validated`,
      "An annotation file this large is unusual; check the document it belongs to.",
      { oversize: scan.oversize },
    );
  }

  if (scan.futureActive > 0) {
    r.warn(
      `${scan.futureActive} active annotation file(s) carry a newer schema than this build understands`,
      "Update Tandem. Until then those annotations are left on disk untouched rather than loaded.",
      { futureActive: scan.futureActive },
    );
  }

  reportPartialCopies(r, dir, scan, listArchivePaths);

  if (scan.newest) {
    const ageMs = Date.now() - scan.newest.mtimeMs;
    const ageStr =
      ageMs < 60_000 ? `${Math.floor(ageMs / 1000)}s` : `${Math.floor(ageMs / 60_000)}m`;
    r.pass(`Most recent annotation write: ${scan.newest.name} (${ageStr} ago)`, undefined, {
      name: scan.newest.name,
      mtimeMs: scan.newest.mtimeMs,
      ageMs,
    });
  }

  if (scan.schemaVersion !== null) {
    r.pass(`Annotation schema version: ${scan.schemaVersion}`, undefined, {
      schemaVersion: scan.schemaVersion,
    });
  }

  reportSetAsideFiles(r, dir, scan, listArchivePaths);
  return true;
}
