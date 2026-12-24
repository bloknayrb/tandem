import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { opencodeConfigTarget } from "../../shared/integrations/client-config-paths.js";
import {
  ERROR_CODE_CONFIG_MALFORMED,
  ERROR_CODE_CONFIG_MANUAL_EDIT,
  ERROR_CODE_CONFIG_MANUAL_REMOVE,
  ERROR_CODE_CONFIG_TOO_LARGE,
} from "../../shared/integrations/contract.js";
import { detectOpencodeCli } from "../../shared/integrations/detect-opencode-cli.js";
import {
  isPlainJsonObject,
  jsoncSiblingPath,
  lstatOrNull,
  type OpencodeFile,
  rawTandemEntryIn,
  readOpencodeFile,
  readOpencodeTandemEntry,
} from "../../shared/integrations/opencode-entry.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { resolveAppDataDir } from "../platform.js";
import { setRestrictiveAcl } from "./acl-win.js";
import type {
  DetectedTarget,
  DetectOptions,
  LeafRefusedCallback,
  RemoveEntriesResult,
} from "./apply.js";
import {
  backupDir,
  commitReservedBackup,
  discardReservedBackup,
  pruneOldBackups,
  type ReservedBackup,
  reserveBackup,
  withTransientRenameRetry,
} from "./backup.js";
import { assertPathSafe, ConfigRefusalError } from "./path-safety.js";

/**
 * Isolated writer/detector/remover for OpenCode's `opencode.json` (ADR-060 D3).
 *
 * Security boundaries:
 * - Never imports `token-file.ts` (bearer tokens are passed in by callers).
 * - Uses `lstatSync` only (never `existsSync` / symlink-following reads).
 * - Writes `opencode.json` only. `opencode.jsonc` is read, never written: a
 *   Tandem entry in it is the user's to change (`ERROR_CODE_CONFIG_MANUAL_EDIT`).
 * - Refuses an `opencode.json` whose comments a rewrite would delete, files >
 *   `MAX_CLIENT_CONFIG_BYTES`, non-object roots, and symlinks.
 * - Refusal messages reach a terminal and the log, so they never hold a token.
 * - Supports BOTH OpenCode v2 (`mcp.servers.tandem`) and v1 (`mcp.tandem`).
 */

const OPENCODE_BACKUP_PREFIX = "opencode-json-";

export interface OpenCodeApplyResult {
  changed: boolean;
  backupPath?: string;
  /** `onlyIfPresent` found no Tandem entry to update. */
  absent?: true;
  /** Tandem is configured, but the user's `enabled: false` was kept. */
  switchedOff?: true;
}

/**
 * Detect an OpenCode target using `opencodeConfigTarget` with pre-join UNC
 * screening and symlink-refusing `lstatSync`. Never follows reparse points.
 */
export function detectOpencodeTarget(
  opts: DetectOptions & { xdgConfigHomeOverride?: string },
  onLeafRefused?: LeafRefusedCallback,
): DetectedTarget | null {
  const target = opencodeConfigTarget({
    homeOverride: opts.homeOverride,
    xdgConfigHomeOverride: opts.xdgConfigHomeOverride,
  });
  const inputRefusal = rejectUnsafeWindowsPrefix(target.screenInput);
  if (inputRefusal !== null) {
    console.error(`[Tandem] OpenCode config root rejected: ${inputRefusal}`);
    return null;
  }
  const pathRefusal = rejectUnsafeWindowsPrefix(target.path);
  if (pathRefusal !== null) {
    console.error(`[Tandem] OpenCode config path rejected: ${pathRefusal}`);
    return null;
  }

  let present = false;
  for (const probe of [target.path, target.jsoncPath, path.dirname(target.path)]) {
    try {
      const st = lstatOrNull(probe);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        console.error(`[Tandem] OpenCode config path rejected (symlink): ${probe}`);
        onLeafRefused?.(probe, "symlink");
        return null;
      }
      present = true;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[Tandem] OpenCode config path unreadable (${reason}): ${probe}`);
      onLeafRefused?.(probe, reason);
      return null;
    }
  }

  if (!present && !opts.force) {
    const cliPresence = detectOpencodeCli(
      opts.homeOverride !== undefined
        ? { homeOverride: opts.homeOverride, pathOverride: "" }
        : undefined,
    );
    present = cliPresence !== "NOT_INSTALLED";
  }

  if (!present && !opts.force) return null;
  return { label: "OpenCode", configPath: target.path, kind: "opencode" };
}

/** {@link detectOpencodeTarget} as a list of none or one, to spread. */
export function detectOpencodeTargets(
  opts: DetectOptions,
  onLeafRefused?: LeafRefusedCallback,
): DetectedTarget[] {
  const target = detectOpencodeTarget(opts, onLeafRefused);
  return target === null ? [] : [target];
}

/** Build the OpenCode remote MCP config entry for Tandem (ADR-060 D3). */
export function buildOpencodeTandemEntry(url: string, authToken?: string): Record<string, unknown> {
  return {
    type: "remote",
    url,
    oauth: false,
    ...(authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : {}),
  };
}

/** Refuse to replace an `opencode.json` that changed since it was read: OpenCode
 * and the user write it too. Narrows that race to the rename; does not close it. */
function assertUnchangedSince(configPath: string, rawBefore: string | undefined): void {
  const now = readOpencodeFile(configPath, "opencode.json");
  if ((now.state === "ok" ? now.raw : undefined) === rawBefore && now.state !== "bad") return;
  throw new Error("opencode.json changed while Tandem was updating it, so it was left alone");
}

async function atomicWriteOpencodeJson(
  configPath: string,
  nextJson: string,
  rawBefore: string | undefined,
  appDataDir?: string,
): Promise<string | undefined> {
  const dir = path.dirname(configPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  let reserved: ReservedBackup | undefined;
  let bDir: string | undefined;
  if (rawBefore !== undefined) {
    bDir = backupDir(appDataDir ?? resolveAppDataDir());
    await mkdir(bDir, { recursive: true, mode: 0o700 });
    reserved = await reserveBackup(bDir, OPENCODE_BACKUP_PREFIX);
  }

  let backupPath: string | undefined;
  const tmpPath = path.join(dir, `.opencode.json.tandem-${randomBytes(8).toString("hex")}.tmp`);
  try {
    const fh = await open(tmpPath, "wx", 0o600);
    try {
      await fh.writeFile(nextJson, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (process.platform === "win32") {
      await setRestrictiveAcl(tmpPath);
    } else {
      await chmod(tmpPath, 0o600);
    }
    if (reserved && rawBefore !== undefined) {
      backupPath = await commitReservedBackup(reserved, Buffer.from(rawBefore, "utf8"));
      reserved = undefined;
    }
    assertUnchangedSince(configPath, rawBefore);
    await withTransientRenameRetry(() => rename(tmpPath, configPath), {
      beforeRetry: async () => assertUnchangedSince(configPath, rawBefore),
    });
  } catch (err) {
    // The original is untouched, so a backup of it would only push out an older one.
    if (reserved) await discardReservedBackup(reserved);
    if (backupPath) await unlink(backupPath).catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  if (bDir && backupPath) await pruneAfterWrite(bDir, path.basename(backupPath));
  return backupPath;
}

/** Cap the backups once the write has landed. Failing to is not a failed write. */
async function pruneAfterWrite(dir: string, justWritten: string): Promise<void> {
  try {
    await pruneOldBackups(dir, OPENCODE_BACKUP_PREFIX, ".json", undefined, justWritten);
  } catch {
    // Over the cap until the next write.
  }
}

type EditableFile = Extract<OpencodeFile, { state: "ok" }> | { state: "missing" };

/** A config the OS would not let Tandem read. Not a refusal of its contents, so
 * the wizard says "couldn't write", never "isn't usable JSON". */
class OpencodeUnreadableError extends Error {
  override readonly name = "OpencodeUnreadableError";
}

/** Throw for a file Tandem can't read or use. Messages never carry a token. */
function refuseUnlessReadable(file: OpencodeFile): asserts file is EditableFile {
  if (file.state !== "bad") return;
  if (file.status === "error") throw new OpencodeUnreadableError(file.errorMessage);
  throw new ConfigRefusalError(
    file.oversize ? ERROR_CODE_CONFIG_TOO_LARGE : ERROR_CODE_CONFIG_MALFORMED,
    file.errorMessage,
  );
}

const isAuthorization = (name: string): boolean => name.toLowerCase() === "authorization";

/** OpenCode fills in `{env:NAME}` and `{file:path}`, so such a value is the
 * user's own arrangement for the token, not a copy of it. */
const isUserManagedToken = (value: unknown): boolean =>
  typeof value === "string" && /\{(?:env|file):/.test(value);

function authorizationOf(entry: Record<string, unknown>): unknown {
  const headers = isPlainJsonObject(entry.headers) ? entry.headers : {};
  return Object.entries(headers).find(([name]) => isAuthorization(name))?.[1];
}

/** Does a hand-kept entry already reach this Tandem with the right token? */
function entryIsCurrent(entry: unknown, url: string, authToken?: string): boolean {
  if (!isPlainJsonObject(entry) || entry.type !== "remote" || entry.url !== url) return false;
  const auth = authorizationOf(entry);
  return (
    auth === undefined ||
    authToken === undefined ||
    auth === `Bearer ${authToken}` ||
    isUserManagedToken(auth)
  );
}

/**
 * Tandem's fields laid over the user's entry. `enabled`, `timeout`, other
 * headers and anything else the user set stay; the fields of a former `local`
 * entry go, because OpenCode refuses them on a `remote` one.
 */
export function mergeOpencodeTandemEntry(
  prev: unknown,
  url: string,
  authToken?: string,
): Record<string, unknown> {
  const fresh = buildOpencodeTandemEntry(url, authToken);
  if (!isPlainJsonObject(prev)) return fresh;
  const { command: _command, environment: _environment, cwd: _cwd, ...kept } = prev;
  const { headers: _headers, ...rest } = kept;
  if (isUserManagedToken(authorizationOf(prev))) {
    return { ...kept, type: "remote", url, oauth: false };
  }
  const headers = {
    ...Object.fromEntries(
      Object.entries(isPlainJsonObject(prev.headers) ? prev.headers : {}).filter(
        ([name]) => !isAuthorization(name),
      ),
    ),
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  };
  return {
    ...rest,
    type: "remote",
    url,
    oauth: false,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

/** `root` with Tandem's entry updated wherever it already is, so no old token
 * is left behind; or added once, in the form the file already uses. */
function withTandemEntry(
  root: Record<string, unknown>,
  url: string,
  authToken?: string,
): Record<string, unknown> {
  const mcp = isPlainJsonObject(root.mcp) ? { ...root.mcp } : {};
  const servers = isPlainJsonObject(mcp.servers) ? mcp.servers : undefined;
  const inV1 = mcp.tandem !== undefined;
  const inV2 = servers?.tandem !== undefined;
  if (inV1 || !servers) {
    mcp.tandem = mergeOpencodeTandemEntry(mcp.tandem, url, authToken);
  }
  if (servers && (inV2 || !inV1)) {
    mcp.servers = {
      ...servers,
      tandem: mergeOpencodeTandemEntry(servers.tandem, url, authToken),
    };
  }
  return { ...root, mcp };
}

function manualEditRefusal(message: string): ConfigRefusalError {
  return new ConfigRefusalError(ERROR_CODE_CONFIG_MANUAL_EDIT, message);
}

export interface OpenCodeApplyOptions {
  url: string;
  authToken?: string;
  /** Update an entry that exists; never add one (token rotation). */
  onlyIfPresent?: boolean;
  allowedRoots?: string[];
  appDataDir?: string;
}

/**
 * Atomically put Tandem's remote MCP entry into `opencode.json`.
 *
 * `opencode.jsonc` is only read. OpenCode merges it over `opencode.json`, so it
 * matters here only when it has a Tandem entry of its own, which would win.
 */
export async function applyOpencodeConfig(
  configPath: string,
  opts: OpenCodeApplyOptions,
): Promise<OpenCodeApplyResult> {
  const result = await applyToFile(configPath, opts);
  const switchedOff = !result.absent && readOpencodeTandemEntry(configPath).disabled;
  return { ...result, ...(switchedOff ? { switchedOff } : {}) };
}

async function applyToFile(
  configPath: string,
  opts: OpenCodeApplyOptions,
): Promise<OpenCodeApplyResult> {
  const { json, jsonc } = readBothForMutation(configPath, opts.allowedRoots);
  const jsonEntry = rawTandemEntryIn(json);
  const jsoncEntry = rawTandemEntryIn(jsonc);
  // An unreadable opencode.jsonc counts as no entry here: rotation reports only
  // on an install Tandem can see is connected.
  if (opts.onlyIfPresent && jsonEntry === undefined && jsoncEntry === undefined) {
    return { changed: false, absent: true };
  }
  refuseUnlessReadable(jsonc);
  if (jsoncEntry !== undefined && !entryIsCurrent(jsoncEntry, opts.url, opts.authToken)) {
    throw manualEditRefusal(
      'opencode.jsonc has its own "tandem" MCP entry, with a different address or token. Tandem doesn\'t ' +
        `edit that file: remove the entry, or set its url to ${opts.url} and remove its Authorization header`,
    );
  }
  if (jsoncEntry !== undefined && jsonEntry === undefined) return { changed: false };

  if (json.state === "ok" && json.commented) {
    if (entryIsCurrent(jsonEntry, opts.url, opts.authToken)) return { changed: false };
    const remedy =
      jsonEntry === undefined
        ? `Add this under "mcp" yourself: "tandem": ${JSON.stringify(buildOpencodeTandemEntry(opts.url))}`
        : `Its "tandem" MCP entry is out of date: set the entry's url to ${opts.url} and remove its Authorization header`;
    throw manualEditRefusal(
      `opencode.json has comments or trailing commas that a rewrite would delete, so Tandem left it alone. ${remedy}`,
    );
  }
  const root = json.state === "ok" ? json.root : {};
  return writeIfChanged(
    configPath,
    json,
    withTandemEntry(root, opts.url, opts.authToken),
    opts.appDataDir,
  );
}

function readBothForMutation(
  configPath: string,
  allowedRoots?: string[],
): { json: EditableFile; jsonc: OpencodeFile } {
  assertPathSafe(configPath, allowedRoots ? { allowedRoots } : undefined);
  const json = readOpencodeFile(configPath, "opencode.json");
  const jsonc = readOpencodeFile(jsoncSiblingPath(configPath), "opencode.jsonc");
  refuseUnlessReadable(json);
  return { json, jsonc };
}

async function writeIfChanged(
  configPath: string,
  before: EditableFile,
  nextRoot: Record<string, unknown>,
  appDataDir?: string,
): Promise<OpenCodeApplyResult> {
  if (before.state === "ok" && JSON.stringify(before.root) === JSON.stringify(nextRoot)) {
    return { changed: false };
  }
  const rawBefore = before.state === "ok" ? before.raw : undefined;
  const nextJson = `${JSON.stringify(nextRoot, null, 2)}\n`;
  const backupPath = await atomicWriteOpencodeJson(configPath, nextJson, rawBefore, appDataDir);
  return { changed: true, ...(backupPath ? { backupPath } : {}) };
}

/** `root` without Tandem's entry in either form, or `null` if it has none. */
function withoutTandemEntry(root: Record<string, unknown>): Record<string, unknown> | null {
  if (!isPlainJsonObject(root.mcp)) return null;
  const { tandem, ...mcp } = root.mcp;
  let removed = tandem !== undefined;
  if (isPlainJsonObject(mcp.servers) && "tandem" in mcp.servers) {
    const { tandem: _tandem, ...servers } = mcp.servers;
    mcp.servers = servers;
    removed = true;
  }
  return removed ? { ...root, mcp } : null;
}

export interface OpenCodeRemoveResult extends OpenCodeApplyResult {
  /** Files that still hold the entry, or can't be read to tell. */
  left: string[];
}

/** Atomically remove Tandem's entry from `opencode.json`, and name any file
 * that still has it because Tandem won't edit that file. */
export async function removeOpencodeTandemEntry(
  configPath: string,
  opts: { allowedRoots?: string[]; appDataDir?: string } = {},
): Promise<OpenCodeRemoveResult> {
  const { json, jsonc } = readBothForMutation(configPath, opts.allowedRoots);
  const left: string[] = [];
  if (jsonc.state === "bad" || rawTandemEntryIn(jsonc) !== undefined) {
    left.push(jsoncSiblingPath(configPath));
  }
  const nextRoot = json.state === "ok" ? withoutTandemEntry(json.root) : null;
  if (nextRoot === null) return { changed: false, left };
  if (json.state === "ok" && json.commented) {
    return { changed: false, left: [configPath, ...left] };
  }
  return { ...(await writeIfChanged(configPath, json, nextRoot, opts.appDataDir)), left };
}

/** The Setup Wizard's removal: anything left behind is an error, not "applied". */
export async function removeOpencodeTandemEntryOrThrow(configPath: string): Promise<void> {
  const { left } = await removeOpencodeTandemEntry(configPath);
  if (left.length === 0) return;
  throw new ConfigRefusalError(
    ERROR_CODE_CONFIG_MANUAL_REMOVE,
    `Tandem doesn't edit ${left.map((f) => path.basename(f)).join(" or ")}: ` +
      'remove its "tandem" MCP entry yourself',
  );
}

/** Uninstall-scrub adapter returning the same `RemoveEntriesResult` union as `removeConfigEntries`. */
export async function removeOpencodeConfigEntryForScrub(
  configPath: string,
): Promise<RemoveEntriesResult> {
  try {
    const { changed, left } = await removeOpencodeTandemEntry(configPath);
    if (changed) {
      return { status: "removed", removed: ["tandem"], ...(left.length > 0 ? { left } : {}) };
    }
    if (left.length > 0) return { status: "left-in-place", left };
    return lstatOrNull(configPath) ? { status: "no-op" } : { status: "missing" };
  } catch (err) {
    if (err instanceof OpencodeUnreadableError) {
      return { status: "left-in-place", left: [configPath, jsoncSiblingPath(configPath)] };
    }
    if (err instanceof ConfigRefusalError) {
      const jsoncPath = jsoncSiblingPath(configPath);
      const jsonc = readOpencodeFile(jsoncPath, "opencode.jsonc");
      if (jsonc.state === "bad" || rawTandemEntryIn(jsonc) !== undefined) {
        return { status: "left-in-place", left: [configPath, jsoncPath] };
      }
      return {
        status: "skipped",
        reason: err.reason === ERROR_CODE_CONFIG_TOO_LARGE ? "oversize" : "malformed-json",
      };
    }
    throw err;
  }
}

/** One line for each OpenCode file that may still hold the entry and its token. */
export function leftInPlaceLines(result: { left?: readonly string[] } | object): string[] {
  const left = "left" in result ? (result.left ?? []) : [];
  return left.map(
    (file) => `left ${file} as it was; if it has a "tandem" MCP entry, remove it by hand`,
  );
}

/**
 * Put a rotated token in an OpenCode that has a Tandem entry. False when it has
 * none: a rotation replaces a token and never connects an install.
 */
export async function rotateOpencodeToken(
  configPath: string,
  url: string,
  token: string | null,
): Promise<boolean> {
  const authToken = token ?? undefined;
  const { absent } = await applyOpencodeConfig(configPath, { url, authToken, onlyIfPresent: true });
  return !absent;
}
