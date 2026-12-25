import * as crypto from "node:crypto";
import fs from "fs/promises";
import path from "path";
import { minimumStateBytes } from "../documents/block-count.js";
import { extractText, populateYDoc } from "../mcp/document-model.js";
import { MAX_DOCUMENT_STATE_BYTES } from "../yjs/provider.js";
import { isFlushUnsupported } from "./flush-unsupported.js";
import {
  normalizeAndRecordLineEnding,
  restoreBom,
  restoreLineEndings,
  stripAndRecordBom,
  stripBom,
  toLf,
} from "./line-endings.js";
import { loadMarkdownTree, saveMarkdown } from "./markdown.js";
import { parseLimitError, parseMarkdownTree } from "./md-parse.js";
import { pmdAdapter } from "./pmd-adapter.js";
import type { FormatAdapter, Prepared } from "./types.js";

export type { ApplyContext, FormatAdapter, LoadIssue, Prepared } from "./types.js";

// -- Adapter implementations (ADR-036 two-phase parse/apply) --

/**
 * Does this markdown contain an Obsidian-style `[[wikilink]]`?
 *
 * Exported so its COST is testable on its own: `loadMarkdown` is seconds-slow
 * on the same pathological input, so a timing assertion around the whole
 * `apply` measures remark rather than this.
 *
 * `[` is EXCLUDED from the negated class, and that is load-bearing rather than
 * tidiness: with `[` admitted, every `[[` start re-scans the rest of the line
 * before failing, so an unterminated `[[` in a long line is quadratic —
 * `"see [[note ".repeat(20000)` measured 3.3 s. This runs synchronously inside
 * the Y.Doc transact on every open AND every file-watcher reload, so that time
 * is a stall of Hocuspocus sync and every other open document. Excluding `[`
 * costs no matches: a wikilink target cannot contain one, so `[[note]]`,
 * `![[image.png]]` and `[[note|alias]]` all still match, at 0.5 ms on that
 * same input.
 */
export function containsWikilink(content: string): boolean {
  return /\[\[[^[\]\n]+\]\]/.test(content);
}

const markdownAdapter: FormatAdapter = {
  async parse(content): Promise<Prepared> {
    // Decode here, not at the consumer. `unified().parse` accepts a Buffer
    // (it is VFile-compatible), so a Buffer used to flow all the way through
    // and only surfaced once something did real string work on it. Mirrors
    // `plaintextAdapter.parse` below.
    const prepared: Prepared = {
      format: "md",
      content: typeof content === "string" ? content : content.toString("utf-8"),
      tree: null,
      issues: [],
    };
    // The parse is the expensive half (#2610), so it happens here, bounded
    // (`md-parse.ts`), and not at all when the block count alone already puts
    // the document over the limit: `assertPreparedFits` runs the same
    // `minimumStateBytes` on this same object and refuses it.
    if (minimumStateBytes(prepared) > MAX_DOCUMENT_STATE_BYTES) return prepared;
    prepared.tree = await parseMarkdownTree(stripBom(toLf(prepared.content)));
    return prepared;
  },
  apply(doc, prepared, ctx) {
    if (prepared.format !== "md") return [];
    // Never parse here: a null tree is one the size checks refuse, and every
    // caller runs `assertPreparedFits` first. Throwing before any write keeps a
    // caller that forgot from parsing an unbounded document on the main thread.
    if (prepared.tree === null) throw parseLimitError("block-count");
    loadMarkdownTree(doc, prepared.content, prepared.tree);
    // Obsidian-style vaults are out of scope for v1 (#1753): `[[wikilinks]]`
    // and `![[embeds]]` have no mdast representation here, so they survive as
    // literal text and pick up a `\` escape on save. Warn once per file per
    // open rather than pretending to support them — `notifyIssue`
    // dedups on `load-other:${dedupSource}`. This is `apply` rather than
    // `parse` because only `ApplyContext` carries the file name.
    //
    // The `a[[i]]` false positive (R indexing, a nested Python list literal,
    // in prose or inside a fence) is ACCEPTED, not engineered around: the
    // notification is warn-only, changes no bytes and blocks nothing, whereas
    // excluding fenced regions would mean a second scanner agreeing with the
    // parser about fence boundaries.
    if (containsWikilink(prepared.content)) {
      return [
        {
          message:
            `${ctx?.fileName ?? "This document"} contains [[wikilinks]]. Tandem does not ` +
            `preserve them — they are saved as literal text. Obsidian-style vaults are not ` +
            `supported in this release.`,
        },
      ];
    }
    return [];
  },
  save(doc) {
    return saveMarkdown(doc);
  },
};

const plaintextAdapter: FormatAdapter = {
  async parse(content): Promise<Prepared> {
    const text = typeof content === "string" ? content : content.toString("utf-8");
    return { format: "other", content: text, issues: [] };
  },
  apply(doc, prepared) {
    if (prepared.format !== "other") return [];
    populateYDoc(doc, stripAndRecordBom(doc, normalizeAndRecordLineEnding(doc, prepared.content)));
    return [];
  },
  save(doc) {
    // Restoring here rather than inside `extractText` is deliberate: that
    // function is also the flat-offset coordinate system every annotation range
    // is expressed in (Critical Rule 5), and a `\r` there would shift every
    // offset past it. Only the disk-bound copy gets the file's own endings.
    return restoreBom(doc, restoreLineEndings(doc, extractText(doc)));
  },
};

// -- Registry --

const adapters: Record<string, FormatAdapter> = {
  md: markdownAdapter,
  other: plaintextAdapter, // covers txt, html, and any other plaintext-routed format
  pmd: pmdAdapter,
};

/**
 * Formats whose adapter decodes the file's bytes itself: `.pmd` (strict UTF-8,
 * so invalid bytes are refused rather than read as U+FFFD and written back into
 * the sections a save keeps). Every disk read that feeds an adapter reads these
 * as a Buffer.
 */
export function readsBytes(format: string): boolean {
  return format === "pmd";
}

/** Look up the adapter for a given format string. Unknown formats fall back
 * to the plaintext adapter. */
export function getAdapter(format: string): FormatAdapter {
  return adapters[format] ?? plaintextAdapter;
}

// -- Shared helpers --

/**
 * Atomic rename retry constants. Windows can throw EPERM/EACCES when another
 * process (AV scanner, file indexer, or a stale handle) is briefly holding the
 * destination file. A handful of short retries with exponential backoff clears
 * virtually all such contention in practice.
 */
const RENAME_MAX_RETRIES = 3;
const RENAME_RETRY_BASE_MS = 50;

async function renameWithRetry(tempPath: string, filePath: string): Promise<void> {
  for (let attempt = 0; attempt < RENAME_MAX_RETRIES; attempt++) {
    try {
      await fs.rename(tempPath, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === "EPERM" || code === "EACCES") && attempt < RENAME_MAX_RETRIES - 1) {
        await new Promise((r) => setTimeout(r, RENAME_RETRY_BASE_MS * 2 ** attempt));
        continue;
      }
      await fs.unlink(tempPath).catch(() => {});
      throw err;
    }
  }
}

/**
 * Filename prefix for atomic-write temp siblings. Exported so the startup
 * reaper (`reaper.ts`) can build the exact same name shape it sweeps for.
 */
export const ATOMIC_TEMP_PREFIX = ".tandem-tmp-";

/**
 * Produce a unique temp filename in the same directory as `filePath`. Uses a
 * random suffix so concurrent writers to the same directory cannot collide on
 * a shared `Date.now()` millisecond (the annotation store writes multiple
 * files in the same directory in parallel).
 */
export function tempSiblingPath(filePath: string): string {
  const rand = crypto.randomBytes(6).toString("hex");
  return path.join(path.dirname(filePath), `${ATOMIC_TEMP_PREFIX}${Date.now()}-${rand}`);
}

/**
 * Permission bits of the file a save is about to replace, or `undefined` to
 * create the replacement at the process default (today's behaviour) — for a
 * new file, on Windows (mode bits do not carry its access control), for
 * anything but a regular file, or for any stat failure. The catch also covers
 * a partial stat double such as `{ mtimeMs }` (its `isFile` call throws),
 * which would otherwise yield `undefined & 0o666 === 0`: a mode-0000 file.
 *
 * `stat`, never `lstat`: the rename replaces a symlink with a regular file
 * either way, so the mode that matters is the file it points at. Execute bits
 * are dropped (`& 0o666`): a document is never executable, and keeping them
 * would make a save wider than the old default. Never throws, so the
 * cleanup contract in `writeTempThenRename` is unchanged.
 */
async function existingMode(filePath: string): Promise<number | undefined> {
  if (process.platform === "win32") return undefined;
  try {
    const st = await fs.stat(filePath);
    return st.isFile() ? st.mode & 0o666 : undefined;
  } catch {
    return undefined;
  }
}

/** Options for `atomicWrite`. */
export interface AtomicWriteOptions {
  /**
   * POSIX permission ceiling for the written file (#2266). The temp is created
   * at `(replaced file's mode ?? 0o666) & maxMode`, so the ceiling only ever
   * REMOVES bits — it cannot widen a file, and it is applied at create time
   * rather than by a chmod. Ignored on Windows, mirroring `existingMode`.
   * Omitted: today's behaviour exactly (the replaced file's mode, else the
   * process default).
   */
  maxMode?: number;
}

/**
 * A mode ceiling for a file DERIVED from `sourcePath` (the annotation-export
 * sidecar, convert output): the owner keeps read/write, and group/other get at
 * most what the source grants them — `0o600 | (src & 0o066)`. So a `0600`
 * document yields a `0600` derivative, a `0640` one `0640`, a `0444` one
 * `0644` (world-readable source, world-readable derivative, but writable by its
 * owner), and a `0400` one `0600`.
 *
 * `undefined` — no ceiling — for an `upload://` source (no file on disk), on
 * Windows, and whenever the source cannot be stat'd as a regular file.
 */
export async function derivedFileModeCeiling(sourcePath: string): Promise<number | undefined> {
  if (sourcePath.startsWith("upload://")) return undefined;
  const src = await existingMode(sourcePath);
  return src === undefined ? undefined : 0o600 | (src & 0o066);
}

/** The temp's create mode: the replaced file's mode, capped by `maxMode` on POSIX. */
async function tempMode(
  filePath: string,
  maxMode: number | undefined,
): Promise<number | undefined> {
  const existing = await existingMode(filePath);
  if (maxMode === undefined || process.platform === "win32") return existing;
  return (existing ?? 0o666) & maxMode;
}

/** Directories whose filesystem refused fsync once; later saves skip the flush. */
const flushRefusedDirs = new Set<string>();

/**
 * Body of `atomicWrite`: write a temp sibling,
 * then rename it over the target.
 *
 * The temp is created at the replaced file's mode (#2266), so saving a
 * `chmod 600` document no longer widens it to the umask default. The umask
 * still applies at create, so the result is `original & 0o666 & ~umask` — never wider
 * than the original, and never wider than before this fix. Bits the umask
 * strips are deliberately NOT restored: no chmod runs at all, because a
 * path-based chmod follows a symlink swapped in after the create, and
 * re-granting group bits can widen access when the rename hands the file
 * Tandem's group rather than the original's. `wx` refuses a pre-existing
 * entry at the temp name rather than writing through it.
 *
 * An optional `maxMode` (app-data store files at `0600`, derived files at the
 * source's ceiling) is ANDed into that create mode, so it narrows and never
 * widens, and it keeps the same no-chmod shape: an existing `0644` store file
 * becomes `0600` the next time it is rewritten, and a file that is never
 * rewritten keeps whatever mode it has.
 *
 * The temp is fsynced before the rename publishes it (`flush: true`), so a
 * power loss or OS crash cannot leave the document renamed into place but
 * empty or zero-filled — the failure an unflushed tmp+rename has on XFS and
 * possibly NTFS. macOS `fsync` does not flush the drive's own cache (Node has
 * no `F_FULLFSYNC`), so APFS gets only part of this. The directory is NOT
 * fsynced: a lost rename leaves the complete previous file (or, for a file
 * being created, no file), never a torn one.
 *
 * Hard links are not preserved, by design (#1823). The rename gives the path a new
 * inode, so another name hard-linked to the old file keeps the old content. Keeping
 * the link would mean writing in place when `nlink > 1`, which gives up crash
 * atomicity: a power loss mid-write tears the user's document. That is a worse
 * failure than a stale second name. The rename likewise replaces a symlink at
 * `filePath` with a regular file (see `existingMode`).
 */
async function writeTempThenRename(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const mode = await tempMode(filePath, options.maxMode);
  const dir = path.dirname(filePath);
  let tempPath = tempSiblingPath(filePath);
  try {
    await writeTemp(tempPath, content, mode, !flushRefusedDirs.has(dir));
  } catch (err) {
    // A filesystem that refuses fsync keeps the pre-flush behaviour rather
    // than failing every save. A fresh temp name: the first is already gone.
    if (flushRefusedDirs.has(dir) || !isFlushUnsupported(err)) throw err;
    flushRefusedDirs.add(dir);
    tempPath = tempSiblingPath(filePath);
    await writeTemp(tempPath, content, mode, false);
  }
  await renameWithRetry(tempPath, filePath);
}

/**
 * Create `tempPath` exclusively and write `content` to it.
 *
 * On a failed write, unlink the partial temp before rethrowing — mirroring
 * `renameWithRetry`'s own failure arm. A partial sibling in the USER's document
 * directory is never reaped (the boot reaper sweeps the annotations + sessions
 * dirs only).
 * The unlink is swallowed: the write error is the one the caller must see, and
 * the temp may legitimately not exist (an ENOSPC that failed before `open`).
 * An EEXIST is not ours to unlink. (#1850)
 */
async function writeTemp(
  tempPath: string,
  content: string,
  mode: number | undefined,
  flush: boolean,
): Promise<void> {
  try {
    await fs.writeFile(tempPath, content, { flag: "wx", mode, flush, encoding: "utf-8" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

/**
 * Tail of the in-flight write chain per resolved target path. Two writes to
 * one path each have their own temp, so without this the rename that lands
 * LAST wins — and the fsync above makes "last" a race between threadpool
 * jobs, letting an older snapshot (an annotation envelope, a session) be
 * renamed over a newer one. Chaining makes renames land in call order, and
 * callers pass content already snapshotted, so call order is snapshot order.
 */
const writeChains = new Map<string, Promise<void>>();

function serializedWrite(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  return runSerialized(writeChains, path.resolve(filePath), () =>
    writeTempThenRename(filePath, content, options),
  );
}

/**
 * Delete `filePath` in the same queue its atomic writes use, so a write already
 * under way lands first and is then removed. A bare `unlink` can run between a
 * write's temp file and its rename, and the rename brings the file back (#2361).
 * Rejects as `fs.unlink` does, `ENOENT` included, after a few tries when a
 * Windows virus scanner still holds the file that was just written.
 */
export function unlinkSerialized(filePath: string): Promise<void> {
  return runSerialized(writeChains, path.resolve(filePath), async () => {
    for (let triesLeft = 4; ; triesLeft--) {
      try {
        return await fs.unlink(filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (triesLeft === 0 || (code !== "EBUSY" && code !== "EPERM")) throw err;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  });
}

/**
 * Run `task` after every task previously queued under `key` in `chains` has
 * settled, so tasks on one key run strictly in call order. A failed task does
 * not stall the queue; its rejection reaches only its own caller. The entry is
 * dropped once the queue drains, so `chains` does not grow with every key seen.
 * `await chains.get(key)` waits for the queue to drain and never rejects.
 */
export function runSerialized(
  chains: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<void>,
): Promise<void> {
  const next = (chains.get(key) ?? Promise.resolve()).then(task);
  const tail = next.catch(() => {});
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return next;
}

/**
 * Atomic file write: write to a temp file, then rename.
 * Prevents partial writes on crash. Retries the rename up to 3 times on
 * EPERM/EACCES (Windows file-handle contention) with exponential backoff, and
 * cleans up the temp sibling on a failed write (#1850).
 */
export function atomicWrite(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  return serializedWrite(filePath, content, options);
}
