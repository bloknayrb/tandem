/**
 * A new file beside the user's document, with its content in another format:
 * under a name nobody has, no easier to read than the document, and marked as
 * from the internet when the document is. Save As on a `.pmd`
 * (`mcp/convert.ts`) and the `.pmd` copy of a `.md` (`mcp/pmd-copy.ts`).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { resolveAppDataDir } from "../platform.js";
import { snapshotBeforeFirstWrite } from "./doc-backup.js";
import { atomicWrite, derivedFileModeCeiling } from "./index.js";

/**
 * Classify a "no permission on the output directory" failure, whichever syscall
 * happened to trip on it.
 *
 * `findAvailablePath`'s probe and `atomicWrite`'s write are two
 * mouths of ONE funnel: Tandem cannot write beside the document. Which fails
 * first is ACL-shape- and platform-dependent, so classifying only one leaves
 * the other reporting the same user-visible cause as something else. Measured
 * on Windows 11 (26200), unprivileged: with `icacls <dir> /deny <sid>:(WD,AD)`
 * (the ORDINARY read-but-not-write directory) the probe answers ENOENT and
 * the failure lands on `atomicWrite`'s writeFile as EPERM.
 *
 * Unclassified, that falls into `_shared.ts`'s shared `EBUSY`/`EPERM` → 423
 * arm, whose detail `sendApiError` OVERRIDES with "File is locked by another
 * program." Nothing is locked, so the user retries and fails forever.
 *
 * Fixed at the throw site rather than in `_shared.ts`: that 423 arm is right for
 * its other producers, where `EPERM` really does mean a Windows sharing
 * violation. POSIX reports `EACCES` for these same conditions and already
 * mapped correctly (403); this makes Windows agree.
 *
 * Returns the error to THROW: anything that is not a permission errno comes back
 * untouched, so the caller's `throw` re-raises the original unchanged.
 */
function asOutputPermissionError(err: unknown, outputDir: string): unknown {
  const code = (err as NodeJS.ErrnoException).code;
  if (code !== "EACCES" && code !== "EPERM") return err;
  return Object.assign(new Error(`Permission denied writing to output directory: ${outputDir}`), {
    code: "PERMISSION_DENIED",
  });
}

const MAX_ATTEMPTS = 1000;

/**
 * Whether anything has this name. `lstat`, so a link counts whatever it points
 * at: following one could reach a share (#1417), and a dangling one would read
 * as free and be replaced by the write.
 */
async function exists(candidate: string): Promise<boolean> {
  try {
    await fs.lstat(candidate);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    // Second mouth of the funnel (see `asOutputPermissionError`).
    throw asOutputPermissionError(err, path.dirname(candidate));
  }
}

/**
 * `basePath`, or it with `-1`, `-2`, etc. before the extension if that name is
 * in use. `taken` rules out a name no file holds.
 */
async function findAvailablePath(
  basePath: string,
  taken: (candidate: string) => Promise<boolean> = async () => false,
): Promise<string> {
  const ext = path.extname(basePath);
  const stem = basePath.slice(0, basePath.length - ext.length);
  for (let n = 0; n < MAX_ATTEMPTS; n++) {
    const candidate = n === 0 ? basePath : `${stem}-${n}${ext}`;
    if (!(await exists(candidate)) && !(await taken(candidate))) return candidate;
  }
  throw Object.assign(
    new Error(`Could not find an available filename after ${MAX_ATTEMPTS} attempts.`),
    { code: "CONFLICT" },
  );
}

/**
 * Write `text` beside `source` as `<its name><ext>`, or `-1`, `-2`, etc.
 * Answers the path. A folder that can't be written throws `PERMISSION_DENIED`.
 */
export async function writeBeside(
  source: string,
  ext: string,
  text: string,
  taken?: (candidate: string) => Promise<boolean>,
): Promise<string> {
  const target = await findAvailablePath(besidePath(source, ext), taken);
  // Best-effort TOCTOU: a file created between the check and this write would
  // be clobbered. The snapshot no-ops while the path is (still) free, so it only
  // costs anything in exactly the racy case.
  try {
    await snapshotBeforeFirstWrite(target, { appDataDir: resolveAppDataDir() });
    // #2266: the output is the document's content, so it is no more readable
    // to group/other than the source document (owner keeps read/write).
    await atomicWrite(target, text, { maxMode: await derivedFileModeCeiling(source) });
  } catch (err: unknown) {
    // The other mouth of the funnel, and the more reachable one: a directory the
    // user can read but not write. See `asOutputPermissionError`. Non-permission
    // write failures (ENOSPC, EROFS, …) re-raise unchanged and stay
    // INTERNAL_ERROR / 500, which is right.
    throw asOutputPermissionError(err, path.dirname(target));
  }
  await carryInternetMark(source, target);
  return target;
}

/** `source`'s own name with another extension, in its folder. */
export const besidePath = (source: string, ext: string): string =>
  path.join(path.dirname(source), `${path.basename(source, path.extname(source))}${ext}`);

/** A real mark is a few hundred bytes. */
const MAX_MARK_BYTES = 64 * 1024;

/**
 * Windows marks a file that came from the internet (`ZoneId` 3 or 4 in its
 * `Zone.Identifier` stream), and other programs open it with care. Its copy
 * gets the same mark, and nothing else of the stream, which can name the site.
 * Written before anything opens the copy, so no watcher sees it as a change. A
 * drive that keeps no streams leaves it unmarked. `comments_export.rs` does the
 * same for a PDF.
 */
export async function carryInternetMark(
  source: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== "win32" || rejectUnsafeWindowsPrefix(source) !== null) return;
  try {
    const mark = await readHead(`${source}:Zone.Identifier`);
    if (!/^\s*ZoneId\s*=\s*0*[34](?!\d)/im.test(mark)) return;
    await fs.writeFile(`${target}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // The common case: the document has no mark.
    if (code !== "ENOENT") console.warn(`[Tandem] The internet mark was not carried over: ${code}`);
  }
}

async function readHead(file: string): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_MARK_BYTES), 0);
    return buffer.toString("latin1", 0, bytesRead);
  } finally {
    await handle.close();
  }
}
