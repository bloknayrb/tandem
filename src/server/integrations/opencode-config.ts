import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { opencodeConfigTarget } from "../../shared/integrations/client-config-paths.js";
import {
  ERROR_CODE_CONFIG_MALFORMED,
  ERROR_CODE_CONFIG_TOO_LARGE,
  MAX_CLIENT_CONFIG_BYTES,
} from "../../shared/integrations/contract.js";
import { detectOpencodeCli } from "../../shared/integrations/detect-opencode-cli.js";
import {
  hasBlockingJsoncSibling,
  isPlainJsonObject,
  lstatOrNull,
  type OpenCodeReadResult,
  projectOpencodeMcpEntry,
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

export {
  hasBlockingJsoncSibling,
  type OpenCodeReadResult,
  projectOpencodeMcpEntry,
  readOpencodeTandemEntry,
};

/**
 * Isolated writer/detector/remover for OpenCode's `opencode.json` (ADR-060 D3).
 *
 * Security boundaries:
 * - Never imports `token-file.ts` (bearer tokens are passed in by callers).
 * - Uses `lstatSync` only (never `existsSync` / symlink-following reads).
 * - Refuses comment-bearing `opencode.jsonc` files rather than corrupting user
 *   comments; refuses files > `MAX_CLIENT_CONFIG_BYTES`, non-object roots, or
 *   symlinks.
 * - Supports BOTH OpenCode v2 (`mcp.servers.tandem`) and v1 (`mcp.tandem`).
 */

const OPENCODE_BACKUP_PREFIX = "opencode-json-";

export interface OpenCodeApplyResult {
  changed: boolean;
  backupPath?: string;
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

/** Build the OpenCode remote MCP config entry for Tandem (ADR-060 D3). */
export function buildOpencodeTandemEntry(url: string, authToken?: string): Record<string, unknown> {
  return {
    type: "remote",
    url,
    oauth: false,
    ...(authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : {}),
  };
}

function readJsonObjectForMutation(configPath: string): {
  existed: boolean;
  root: Record<string, unknown>;
  rawBefore?: string;
} {
  const stat = lstatOrNull(configPath);
  if (!stat) return { existed: false, root: {} };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ConfigRefusalError(
      ERROR_CODE_CONFIG_MALFORMED,
      "Refusing to overwrite non-regular opencode.json",
    );
  }
  if (stat.size > MAX_CLIENT_CONFIG_BYTES) {
    throw new ConfigRefusalError(
      ERROR_CODE_CONFIG_TOO_LARGE,
      "opencode.json exceeds maximum size limit",
    );
  }
  let raw = fs.readFileSync(configPath, "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigRefusalError(ERROR_CODE_CONFIG_MALFORMED, "opencode.json is not valid JSON");
  }
  if (!isPlainJsonObject(parsed)) {
    throw new ConfigRefusalError(
      ERROR_CODE_CONFIG_MALFORMED,
      "opencode.json root must be a JSON object",
    );
  }
  if (parsed.mcp !== undefined && !isPlainJsonObject(parsed.mcp)) {
    throw new ConfigRefusalError(
      ERROR_CODE_CONFIG_MALFORMED,
      "opencode.json mcp field must be an object",
    );
  }
  return { existed: true, root: parsed, rawBefore: raw };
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
    let backupPath: string | undefined;
    if (reserved && rawBefore !== undefined) {
      backupPath = await commitReservedBackup(reserved, Buffer.from(rawBefore, "utf8"));
      reserved = undefined;
      if (bDir) {
        await pruneOldBackups(
          bDir,
          OPENCODE_BACKUP_PREFIX,
          ".json",
          undefined,
          path.basename(backupPath),
        );
      }
    }
    await withTransientRenameRetry(() => rename(tmpPath, configPath));
    return backupPath;
  } catch (err) {
    if (reserved) await discardReservedBackup(reserved);
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/** Atomically write Tandem's remote MCP entry into `opencode.json`. */
export async function applyOpencodeConfig(
  configPath: string,
  opts: { url: string; authToken?: string; allowedRoots?: string[]; appDataDir?: string },
): Promise<OpenCodeApplyResult> {
  assertPathSafe(configPath, opts.allowedRoots ? { allowedRoots: opts.allowedRoots } : undefined);
  if (hasBlockingJsoncSibling(configPath)) {
    throw new ConfigRefusalError(
      ERROR_CODE_CONFIG_MALFORMED,
      "Refusing to write opencode.json alongside comment-bearing opencode.jsonc",
    );
  }
  const { existed, root, rawBefore } = readJsonObjectForMutation(configPath);
  const nextRoot: Record<string, unknown> = { ...root };
  const prevMcp = isPlainJsonObject(root.mcp) ? { ...root.mcp } : {};
  const entry = buildOpencodeTandemEntry(opts.url, opts.authToken);
  if (isPlainJsonObject(prevMcp.servers)) {
    prevMcp.servers = { ...prevMcp.servers, tandem: entry };
  } else {
    prevMcp.tandem = entry;
  }
  nextRoot.mcp = prevMcp;
  const nextJson = `${JSON.stringify(nextRoot, null, 2)}\n`;
  if (existed && rawBefore === nextJson) return { changed: false };
  const backupPath = await atomicWriteOpencodeJson(
    configPath,
    nextJson,
    rawBefore,
    opts.appDataDir,
  );
  return { changed: true, ...(backupPath ? { backupPath } : {}) };
}

/** Atomically remove Tandem's entry from `opencode.json` (both v1 `mcp.tandem` and v2 `mcp.servers.tandem`). */
export async function removeOpencodeTandemEntry(
  configPath: string,
  opts: { allowedRoots?: string[]; appDataDir?: string } = {},
): Promise<OpenCodeApplyResult> {
  assertPathSafe(configPath, opts.allowedRoots ? { allowedRoots: opts.allowedRoots } : undefined);
  if (hasBlockingJsoncSibling(configPath)) return { changed: false };
  const { existed, root, rawBefore } = readJsonObjectForMutation(configPath);
  if (!existed || !isPlainJsonObject(root.mcp)) return { changed: false };
  let removed = false;
  const nextMcp: Record<string, unknown> = { ...root.mcp };
  if ("tandem" in nextMcp) {
    delete nextMcp.tandem;
    removed = true;
  }
  if (isPlainJsonObject(nextMcp.servers) && "tandem" in nextMcp.servers) {
    const nextServers = { ...nextMcp.servers };
    delete nextServers.tandem;
    nextMcp.servers = nextServers;
    removed = true;
  }
  if (!removed) return { changed: false };
  const nextRoot: Record<string, unknown> = { ...root, mcp: nextMcp };
  const nextJson = `${JSON.stringify(nextRoot, null, 2)}\n`;
  const backupPath = await atomicWriteOpencodeJson(
    configPath,
    nextJson,
    rawBefore,
    opts.appDataDir,
  );
  return { changed: true, ...(backupPath ? { backupPath } : {}) };
}

/** Uninstall-scrub adapter returning the same `RemoveEntriesResult` union as `removeConfigEntries`. */
export async function removeOpencodeConfigEntryForScrub(
  configPath: string,
): Promise<RemoveEntriesResult> {
  assertPathSafe(configPath);
  if (hasBlockingJsoncSibling(configPath)) return { status: "skipped", reason: "malformed-json" };
  const st = lstatOrNull(configPath);
  if (!st) return { status: "missing" };
  try {
    const res = await removeOpencodeTandemEntry(configPath);
    return res.changed ? { status: "removed", removed: ["tandem"] } : { status: "no-op" };
  } catch (err) {
    if (err instanceof ConfigRefusalError) {
      return {
        status: "skipped",
        reason: err.reason === ERROR_CODE_CONFIG_TOO_LARGE ? "oversize" : "malformed-json",
      };
    }
    throw err;
  }
}
