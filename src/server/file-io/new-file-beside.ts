/**
 * A new file beside the user's document, with its content in another format:
 * under a name nobody has, no easier to read than the document, and marked as
 * from the internet when the document is. Save As on a `.pmd`
 * (`mcp/convert.ts`) and the `.pmd` copy of a `.md` (`mcp/pmd-copy.ts`).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { atomicWrite, derivedFileModeCeiling } from "./index.js";

/**
 * Classify a "no permission on the output directory" failure, whichever syscall
 * happened to trip on it.
 *
 * `firstFree`'s probe, the empty file `reserve` makes, and `atomicWrite`'s
 * write are mouths of ONE funnel: Tandem cannot write beside the document.
 * Which fails first is ACL-shape- and platform-dependent, so classifying only
 * one leaves the others reporting the same user-visible cause as something
 * else. Measured on Windows 11 (26200), unprivileged: with `icacls <dir> /deny
 * <sid>:(WD,AD)` (the ORDINARY read-but-not-write directory) the probe answers
 * ENOENT and the failure lands on the first write as EPERM.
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
    // One mouth of the funnel (see `asOutputPermissionError`).
    throw asOutputPermissionError(err, path.dirname(candidate));
  }
}

/** Rules out a name no file holds. */
type Taken = (candidate: string) => Promise<boolean>;

/**
 * `<source's name><ext>` in its folder, or `-1`, `-2`, etc.: the first that no
 * file has, that `taken` allows, and that `claim` gets.
 */
async function firstFree(
  source: string,
  ext: string,
  taken: Taken,
  claim: Taken = async () => true,
): Promise<string> {
  const base = path.join(path.dirname(source), path.basename(source, path.extname(source)));
  for (let n = 0; n < MAX_ATTEMPTS; n++) {
    const candidate = `${base}${n === 0 ? "" : `-${n}`}${ext}`;
    if (await exists(candidate)) continue;
    if (!(await taken(candidate)) && (await claim(candidate))) return candidate;
  }
  throw Object.assign(
    new Error(`Could not find an available filename after ${MAX_ATTEMPTS} attempts.`),
    { code: "CONFLICT" },
  );
}

const nobody: Taken = async () => false;

/** The name `writeBeside` would use now. */
export const freeNameBeside = async (
  source: string,
  ext: string,
  taken: Taken = nobody,
): Promise<string> => path.basename(await firstFree(source, ext, taken));

/**
 * Write `text` beside `source` under the first free name and answer the path.
 * No file is replaced: the name is taken with an empty file, which fails if
 * another program was quicker, and the text then lands on that one, whole or
 * not at all. A folder that can't be written throws `PERMISSION_DENIED`.
 */
export async function writeBeside(
  source: string,
  ext: string,
  text: string,
  taken: Taken = nobody,
): Promise<string> {
  // #2266: the output is the document's content, so it is no more readable
  // to group/other than the source document (owner keeps read/write).
  const maxMode = await derivedFileModeCeiling(source);
  const target = await firstFree(source, ext, taken, (p) => reserve(p, maxMode));
  try {
    await atomicWrite(target, text, { maxMode });
  } catch (err: unknown) {
    await fs.unlink(target).catch(() => {});
    // Another mouth of the funnel. Non-permission write failures (ENOSPC, …)
    // re-raise unchanged.
    throw asOutputPermissionError(err, path.dirname(target));
  }
  await carryInternetMark(source, target);
  return target;
}

/** Make an empty file there; false when something else got the name first. */
async function reserve(candidate: string, maxMode: number | undefined): Promise<boolean> {
  try {
    await fs.writeFile(candidate, "", { flag: "wx", mode: maxMode ?? 0o666 });
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    // The most reachable mouth: a directory the user can read but not write.
    throw asOutputPermissionError(err, path.dirname(candidate));
  }
}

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
