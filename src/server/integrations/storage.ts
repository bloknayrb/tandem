/**
 * Storage layer for `IntegrationsFile`.
 *
 * Atomic-write semantics + 0o600 file mode mirror `src/server/auth/token-store.ts`.
 * The factory requires an explicit base path — production callers wrap it with
 * `resolveAppDataDir()`; tests pass a `mkdtempSync` path. No silent default.
 *
 * Read recovery (intentionally lossy-to-stderr; backup loss MUST NOT crash startup):
 *   ENOENT          → empty config
 *   malformed JSON  → copy to <basePath>/.broken-backups/integrations-<ts>-<uuid>.json
 *                     (POSIX 0o600 inside a 0o700 dir; on Windows the dir is hardened
 *                     via setRestrictiveAcl BEFORE the copy so the file inherits a
 *                     restricted DACL at create-time — no per-file ACL needed and
 *                     no TOCTOU window). stderr warning; empty config returned.
 *   migration error → preserve original on disk, surface error to caller
 *   dangling defaultIntegrationId → null with stderr warning
 *
 * `backupBrokenFile` is void-returning. The outer try/catch in that function is
 * the single user-visible error channel — any thrown error from the hardening
 * path is caught there and logged via `console.error`. `readIntegrationsFile`
 * always returns an empty config when the JSON is malformed, regardless of
 * whether the backup succeeded. Do NOT rewrap this as "fail-loud" — a corrupt
 * config file MUST NOT crash server startup. The recovery is intentionally
 * lossy-with-stderr.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isFlushUnsupported } from "../file-io/flush-unsupported.js";
import { setRestrictiveAcl } from "./acl-win.js";
import { pruneOldBackups } from "./backup.js";
import { migrateUp } from "./migrations.js";
import {
  emptyIntegrationsFile,
  INTEGRATIONS_SCHEMA_VERSION,
  type IntegrationsFile,
  IntegrationsFileSchema,
} from "./schema.js";

/**
 * `integrations.json` was written by a NEWER Tandem than this build (#1792).
 *
 * A typed error rather than a bare `Error` because every `/api/integrations/*`
 * handler funnels its rejections through `sendInternal`, which flattens them to
 * `{"error":"INTERNAL"}` — so after a downgrade the wizard was dead with no
 * hint of why. The route layer branches on this class to answer 409 with a
 * message the user can act on.
 *
 * `filePath`, and the `message` that embeds it, must not reach a response a
 * caller off-loopback could read: `GET /api/integrations/*` is reachable
 * off-loopback under a non-loopback bind, so `sendInternal` there builds its own
 * text (see CLAUDE.md's MCP/Server gotcha). The one deliberate exception is the
 * launcher's loopback-only, origin-gated POST routes, which return `message`
 * through `sendUnexpected` — see the note at `MAX_ERROR_DETAIL` in
 * `launcher/api-routes.ts`.
 */
export class IntegrationsFutureSchemaError extends Error {
  readonly found: number;
  readonly supported: number;
  readonly filePath: string;

  constructor(found: number, supported: number, filePath: string) {
    super(
      `integrations.json schemaVersion ${found} is newer than this Tandem build supports (${supported}). Update Tandem or remove ${filePath}.`,
    );
    this.name = "IntegrationsFutureSchemaError";
    this.found = found;
    this.supported = supported;
    this.filePath = filePath;
  }
}

/**
 * `integrations.json` is there but is not a config: half-written, emptied, or
 * without a schema version. Thrown only by `readOrThrowIfMalformed`. The
 * message names no path, so it can reach the log as it is.
 */
export class IntegrationsMalformedError extends Error {
  constructor() {
    super("integrations.json is not readable JSON with a schema version");
    this.name = "IntegrationsMalformedError";
  }
}

export const INTEGRATIONS_FILE_NAME = "integrations.json";

/** Subdirectory under appDataDir that holds malformed-JSON backups. */
export const BROKEN_BACKUPS_DIR_NAME = ".broken-backups";

/** Filename prefix for broken-integrations backups. */
const BROKEN_BACKUP_PREFIX = "integrations-";

/** Filename suffix for broken-integrations backups. */
const BROKEN_BACKUP_SUFFIX = ".json";

/**
 * Cap on broken-integrations backups kept on disk. Corruption is rare;
 * 5 gives forensic history without unbounded disk growth.
 */
export const MAX_BROKEN_BACKUPS = 5;

export interface IntegrationsStore {
  read(): Promise<IntegrationsFile>;
  /**
   * `read`, but a malformed file throws {@link IntegrationsMalformedError}
   * instead of reading as empty, and is not backed up (#2145). For a caller
   * that retries: another program may be halfway through writing the file, and
   * "empty" would be acted on as "no integration set up".
   */
  readOrThrowIfMalformed(): Promise<IntegrationsFile>;
  write(file: IntegrationsFile): Promise<void>;
  readonly filePath: string;
}

export function createIntegrationsStore(basePath: string): IntegrationsStore {
  if (!basePath || basePath.length === 0) {
    throw new Error("createIntegrationsStore: basePath is required");
  }
  if (!path.isAbsolute(basePath)) {
    throw new Error(`createIntegrationsStore: basePath must be absolute (got "${basePath}")`);
  }
  const filePath = path.join(basePath, INTEGRATIONS_FILE_NAME);

  return {
    filePath,
    read: () => readIntegrationsFile(filePath),
    readOrThrowIfMalformed: () => readIntegrationsFile(filePath, true),
    write: (file) => writeIntegrationsFile(filePath, file),
  };
}

async function readIntegrationsFile(
  filePath: string,
  throwIfMalformed = false,
): Promise<IntegrationsFile> {
  const onMalformed = async (): Promise<IntegrationsFile> => {
    if (throwIfMalformed) throw new IntegrationsMalformedError();
    await backupBrokenFile(filePath);
    return emptyIntegrationsFile();
  };

  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyIntegrationsFile();
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return onMalformed();
  }

  const version = readSchemaVersion(parsed);
  if (version === null) return onMalformed();
  if (version > INTEGRATIONS_SCHEMA_VERSION) {
    throw new IntegrationsFutureSchemaError(version, INTEGRATIONS_SCHEMA_VERSION, filePath);
  }

  const migrated = migrateUp(parsed, version, INTEGRATIONS_SCHEMA_VERSION);
  // Normalize legacy http://localhost URLs to http://127.0.0.1 before schema
  // validation. The LoopbackUrl validator accepts only 127.0.0.1; a v3 file on
  // disk may carry localhost URLs (auto-config always wrote 127.0.0.1, but
  // manual edits could differ). v1/v2 files cannot reach here carrying one:
  // migrateUp runs first and parses each step through IntegrationsFileV1Schema
  // / IntegrationsFileV2Schema, whose `url` fields are already LoopbackUrl, so
  // such a file throws before normalization. Normalize silently here; the
  // corrected value is persisted on the next write.
  const normalized = normalizeLocalhostUrls(migrated);
  const result = IntegrationsFileSchema.safeParse(normalized);
  if (!result.success) {
    throw new Error(
      `integrations.json failed validation after migration (${result.error.message}). Original file preserved at ${filePath}.`,
    );
  }

  return enforceReferentialIntegrity(result.data);
}

async function writeIntegrationsFile(filePath: string, file: IntegrationsFile): Promise<void> {
  IntegrationsFileSchema.parse(file);
  await atomicWriteConfigFile(filePath, JSON.stringify(file, null, 2) + "\n");
}

/**
 * Read a small JSON file of Tandem's own, synchronously, for the one-shot
 * markers (#2197's greeting, #2198's walkthrough): `null` when there is no
 * file, `"unreadable"` for anything else that is not a regular file within
 * `maxBytes` holding valid JSON — a symlink, a directory, an oversized or
 * truncated file. `lstat`, so a planted symlink is refused rather than
 * followed. Never throws; the caller checks the shape.
 */
export function readBoundedJsonFileSync(
  filePath: string,
  maxBytes: number,
): unknown | null | "unreadable" {
  let raw: string;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return "unreadable";
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return "unreadable";
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return "unreadable";
  }
}

/**
 * Atomic write for a small config file under the app-data dir: temp file
 * (`wx`, 0o600) → rename, with an EXDEV fallback and a POSIX chmod backstop.
 * Exported so sibling stores (Models registry) reuse this ONE copy of the
 * temp-rename + symlink-refusal logic instead of duplicating it. Callers
 * validate/serialize their own payload before calling.
 */
export async function atomicWriteConfigFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const name = path.basename(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  warnIfWindowsDataDirOutsideLocalAppData(dir, name);

  const tmp = path.join(dir, `.${name}.${randomUUID()}.tmp`);

  const fh = await fs.promises.open(tmp, "wx", 0o600);
  try {
    try {
      await fh.writeFile(content, "utf8");
      // Durable before the rename publishes it; a filesystem that refuses fsync
      // keeps the unflushed write, as `atomicWrite` does.
      await fh.sync().catch((err: unknown) => {
        if (!isFlushUnsupported(err)) throw err;
      });
    } finally {
      await fh.close();
    }
  } catch (err) {
    // The content may hold a secret: don't leave part of it behind. After the
    // close, because Windows won't delete an open file.
    await fs.promises.unlink(tmp).catch(() => {
      /* best-effort tmp cleanup */
    });
    throw err;
  }

  try {
    await fs.promises.rename(tmp, filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      await writeViaOpen(filePath, content);
      await fs.promises.unlink(tmp).catch(() => {
        /* best-effort tmp cleanup */
      });
    } else {
      await fs.promises.unlink(tmp).catch(() => {
        /* best-effort tmp cleanup */
      });
      throw err;
    }
  }

  if (process.platform !== "win32") {
    await fs.promises.chmod(filePath, 0o600);
  }
}

/**
 * Mirrors the warning in `src/server/auth/token-store.ts:writeTokenToFile`.
 * On Windows the access-control story is NTFS ACL inheritance from the
 * parent directory, not POSIX 0o600. If the data dir resolves outside
 * `%LOCALAPPDATA%` (e.g. the user has remapped Tandem's app data via
 * `TANDEM_APP_DATA_DIR`), ACL inheritance may not restrict access to the
 * current user. Defense-in-depth via cross-process file mode is not
 * available; the warning is the user-visible signal. Issue #643 tracks
 * a deeper ACL solution.
 */
function warnIfWindowsDataDirOutsideLocalAppData(dir: string, name: string): void {
  if (process.platform !== "win32") return;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return;
  const normalizedDir = path.resolve(dir).toLowerCase();
  const normalizedLocal = path.resolve(localAppData).toLowerCase();
  if (!normalizedDir.startsWith(normalizedLocal)) {
    console.warn(
      `[tandem] ${name} dir is outside %LOCALAPPDATA% (${dir}); NTFS ACL inheritance may not restrict access to current user`,
    );
  }
}

/**
 * EXDEV fallback path. Open the destination directly with O_CREAT|O_EXCL via
 * the "wx" flag; if the file already exists, lstat-check it is not a symlink
 * before reopening in "w" mode.
 *
 * Known limitation: there is a TOCTOU window between the lstat and the "w"
 * open during which an attacker with write access to the directory could
 * substitute a symlink. Node does not expose O_NOFOLLOW or openat(2); closing
 * the window fully would require a native addon. In practice the data dir is
 * under `%LOCALAPPDATA%` / `~/.local/share/` and writable only by the current
 * user. The outer `chmod 0o600` at the end of `atomicWriteConfigFile` is the
 * cross-process backstop; the in-function chmod here closes the transient
 * window between fh.close() and that outer chmod where an existing-file "w"
 * open would otherwise inherit the prior mode bits.
 */
async function writeViaOpen(filePath: string, content: string): Promise<void> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(filePath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const stat = await fs.promises.lstat(filePath);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Refusing to write through symlink at ${filePath}. Remove the symlink and retry.`,
        );
      }
      fh = await fs.promises.open(filePath, "w", 0o600);
    } else {
      throw err;
    }
  }
  try {
    await fh.writeFile(content, "utf8");
    if (process.platform !== "win32") {
      await fh.chmod(0o600);
    }
  } finally {
    await fh.close();
  }
}

/**
 * Resolve the broken-backups directory under `appDataDir` (which is the
 * dir containing `integrations.json`).
 */
function brokenBackupsDir(appDataDir: string): string {
  return path.join(appDataDir, BROKEN_BACKUPS_DIR_NAME);
}

/**
 * Copy a malformed `integrations.json` into a hardened subdirectory so a
 * human can inspect it after recovery. Void-returning; the outer try/catch
 * is the single user-visible error channel (see the file docblock for why
 * this codepath MUST NOT throw to the caller).
 *
 * Ordering invariant (do NOT reorder):
 *   1. mkdir .broken-backups/
 *   2. setRestrictiveAcl on the dir (Windows only — closes the TOCTOU
 *      window that would otherwise exist between copyFile and a per-file
 *      ACL call)
 *   3. copyFile into the dir with COPYFILE_EXCL (defeats predictable-path
 *      symlink attacks + ms-collision overwrites; UUID suffix makes
 *      collisions astronomically rare anyway)
 *   4. chmod 0o600 on POSIX (file inherits 0o700 dir but the explicit
 *      mode is defense-in-depth)
 *
 * On Windows the file inherits the dir's restricted DACL at create-time;
 * no per-file `setRestrictiveAcl` is needed (and adding one would
 * reintroduce the TOCTOU window the dir-hardening step closes).
 */
async function backupBrokenFile(filePath: string): Promise<void> {
  await backupBrokenJsonFile(filePath, BROKEN_BACKUP_PREFIX);
}

/**
 * Prefix-parameterized twin of `backupBrokenFile`, exported so sibling stores
 * (e.g. the Models registry, `src/server/models/store.ts`) reuse this ONE copy
 * of the ACL/TOCTOU-hardened backup logic instead of duplicating a security
 * path that could drift. The console messages key on `path.basename(filePath)`
 * so the integrations call site's output is byte-identical to before.
 */
export async function backupBrokenJsonFile(filePath: string, prefix: string): Promise<void> {
  const name = path.basename(filePath);
  const dir = brokenBackupsDir(path.dirname(filePath));
  const backupName = `${prefix}${Date.now()}-${randomUUID().slice(0, 8)}${BROKEN_BACKUP_SUFFIX}`;
  const backupPath = path.join(dir, backupName);

  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });

    if (process.platform === "win32") {
      try {
        await setRestrictiveAcl(dir);
      } catch (aclErr) {
        throw new Error(
          `failed to apply restrictive ACL to broken-backups dir ${dir}: ${
            aclErr instanceof Error ? aclErr.message : String(aclErr)
          }`,
          { cause: aclErr },
        );
      }
    }

    await fs.promises.copyFile(filePath, backupPath, fs.constants.COPYFILE_EXCL);

    if (process.platform !== "win32") {
      await fs.promises.chmod(backupPath, 0o600).catch(() => {
        /* file inherits 0o700 dir mode; the explicit chmod is defense-in-depth */
      });
    }

    console.error(
      `[tandem] ${name} was malformed; backed up to ${path.join(
        BROKEN_BACKUPS_DIR_NAME,
        backupName,
      )}. The original is left in place; an empty config is used for this read.`,
    );
  } catch (err) {
    // Best-effort cleanup of any partial backup. The outer catch is the
    // single user-visible signal — the caller returns an empty config
    // regardless, so a corrupt config never crashes startup.
    await fs.promises.rm(backupPath, { force: true }).catch(() => {
      /* nothing more to do — the throw below is the signal */
    });
    console.error(
      `[tandem] ${name} was malformed and the backup at ${backupPath} failed (${
        err instanceof Error ? err.message : String(err)
      }). The malformed file remains in place; an empty config is returned for this read.`,
    );
  }
}

/**
 * Server-startup hook. Caps the broken-integrations backups dir at
 * `MAX_BROKEN_BACKUPS` newest. Idempotent and bounded — only touches
 * `<appDataDir>/.broken-backups/`. Partial `rm` failures are logged
 * via `pruneOldBackups`' aggregate path and do not throw.
 */
export async function sweepBrokenIntegrationsBackupsOnStartup(appDataDir: string): Promise<void> {
  await sweepBrokenBackupsOnStartup(appDataDir, BROKEN_BACKUP_PREFIX);
}

/**
 * Prefix-parameterized sweep, exported so sibling stores prune their own
 * broken-backups (which share the one `.broken-backups/` dir, distinguished by
 * filename prefix) to the same `MAX_BROKEN_BACKUPS` cap. `pruneOldBackups`
 * filters by prefix, so each store touches only its own files.
 */
export async function sweepBrokenBackupsOnStartup(
  appDataDir: string,
  prefix: string,
): Promise<void> {
  await pruneOldBackups(
    brokenBackupsDir(appDataDir),
    prefix,
    BROKEN_BACKUP_SUFFIX,
    MAX_BROKEN_BACKUPS,
  );
}

/**
 * Read a numeric `schemaVersion` off an unknown parsed config blob, or null if
 * absent/non-numeric. Domain-neutral — exported so sibling config stores (Models
 * registry) share it rather than copy it. (A deeper cleanup would lift the config
 * IO helpers to a neutral floor; see #1123 M1a follow-up.)
 */
export function readSchemaVersion(parsed: unknown): number | null {
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "schemaVersion" in parsed &&
    typeof (parsed as { schemaVersion: unknown }).schemaVersion === "number"
  ) {
    return (parsed as { schemaVersion: number }).schemaVersion;
  }
  return null;
}

/** The JSON-object shape both guards in `normalizeLocalhostUrls` want, or `null`. */
function asJsonObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Replace `http://localhost` with `http://127.0.0.1` at `integrations[].url` —
 * scoped to the one `url` position the schema has rather than walked at every
 * depth, because it runs on the raw post-disk blob before Zod and a
 * depth-agnostic rewrite would rest on the schema staying closed (#1603).
 * Operates on the raw unknown post-migration shape so it runs before Zod
 * validation (which now rejects localhost). Safe to call on any value —
 * non-object / non-array inputs are returned unchanged.
 *
 * The one structural position is derived from the existing v3 schema, which is
 * not widened here: `ClaudeCodeIntegration.url` (required) and
 * `OtherMcpIntegration.url` (optional) both sit directly on an integration
 * record. The scoping deliberately does not key on `kind` — `other-mcp`'s
 * optional `url` must still be normalized. Exported for unit specs (precedent:
 * `readSchemaVersion` above); it gains no other `src/` caller.
 */
export function normalizeLocalhostUrls(data: unknown): unknown {
  const file = asJsonObject(data);
  if (!file || !Array.isArray(file.integrations)) return data;
  return {
    ...file,
    integrations: file.integrations.map((entry) => {
      const record = asJsonObject(entry);
      if (!record || typeof record.url !== "string") return entry;
      // Lookahead, so the separator it anchors on is matched but not consumed —
      // the host is then a plain literal replacement rather than a callback
      // re-running `.replace` over the matched text to put the separator back.
      return {
        ...record,
        url: record.url.replace(/^http:\/\/localhost(?=[:/]|$)/, "http://127.0.0.1"),
      };
    }),
  };
}

function enforceReferentialIntegrity(file: IntegrationsFile): IntegrationsFile {
  if (file.defaultIntegrationId === undefined) return file;
  const exists = file.integrations.some((i) => i.id === file.defaultIntegrationId);
  if (exists) return file;
  console.error(
    `[tandem] integrations.json defaultIntegrationId "${file.defaultIntegrationId}" does not match any integration; clearing.`,
  );
  return { ...file, defaultIntegrationId: undefined };
}
