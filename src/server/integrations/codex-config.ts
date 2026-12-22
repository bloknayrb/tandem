import fs from "node:fs";
import path from "node:path";

import { codexConfigTarget } from "../../shared/integrations/client-config-paths.js";
import {
  type CodexConfigFile,
  type CodexConfigProblem,
  readCodexConfigFile,
} from "../../shared/integrations/codex-config-file.js";
import {
  type CodexEdit,
  type CodexEntryState,
  codexEntryState,
  removeCodexEntry,
  setCodexEntry,
} from "../../shared/integrations/codex-entry.js";
import {
  ERROR_CODE_CONFIG_MALFORMED,
  ERROR_CODE_CONFIG_MANUAL_EDIT,
  ERROR_CODE_CONFIG_MANUAL_REMOVE,
  ERROR_CODE_CONFIG_TOO_LARGE,
} from "../../shared/integrations/contract.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import type { DetectedTarget, DetectOptions, RemoveEntriesResult } from "./apply.js";
import { replaceClientConfig } from "./client-config-write.js";
import { assertPathSafe, ConfigRefusalError, PathRejectedError } from "./path-safety.js";

/**
 * Write Tandem's entry into Codex's `config.toml`, or take it out.
 *
 * - The file holds the user's other servers and may hold their keys. No message
 *   here repeats any of it.
 * - No token is written: Tandem needs none from this computer, so a rotation
 *   has nothing to change here.
 * - The Codex folder is never created. Codex makes it, and one Codex did not
 *   make is not where it looks.
 * - Codex writes this file as well (an "always allow" answer, for one). A
 *   change that lands during an edit restarts the edit once from the new file.
 */

const CODEX_BACKUP_PREFIX = "codex-toml-";

export interface CodexWriteOptions {
  allowedRoots?: string[];
  appDataDir?: string;
}

export interface CodexApplyResult {
  changed: boolean;
  backupPath?: string;
  /** The entry as Codex will read it, for telling the user what it allows. */
  entry: CodexEntryState | undefined;
}

export interface CodexRemoveResult {
  changed: boolean;
  backupPath?: string;
}

/** A user's own settings leave Codex asking before it replies, or unable to. */
export const repliesHeld = (entry: CodexEntryState): boolean =>
  entry.asksBefore.length > 0 || entry.hidden.length > 0;

/**
 * Find a Codex by its folder, which Codex makes on its first run. None or one,
 * to spread. `force` does not add a missing one: Tandem never makes that folder.
 * A linked folder or file still counts, so setup can show what to add by hand.
 */
export function detectCodexTargets(
  opts: DetectOptions & { codexHomeOverride?: string },
): DetectedTarget[] {
  const target = codexConfigTarget(opts);
  const refusalReason =
    rejectUnsafeWindowsPrefix(target.screenInput) ??
    (target.path === null
      ? "CODEX_HOME is a relative path"
      : rejectUnsafeWindowsPrefix(target.path));
  if (refusalReason !== null || target.path === null) {
    console.error(`[Tandem] Codex config folder rejected: ${refusalReason}`);
    return [];
  }
  try {
    if (!fs.lstatSync(path.dirname(target.path), { throwIfNoEntry: false })) return [];
  } catch {
    return [];
  }
  return [{ label: "Codex", configPath: target.path, kind: "codex" }];
}

const EMPTY_CONFIG = { text: "", root: {} };

export interface CodexInspection {
  file: CodexConfigFile;
  entry: CodexEntryState | undefined;
  /** Connecting Codex would be refused, so the user has to edit the file. */
  manual: boolean;
}

/** Read Codex's file, and work out what {@link applyCodexConfig} would do. */
export function inspectCodexConfig(configPath: string, url: string): CodexInspection {
  const file = readCodexConfigFile(configPath);
  if (file.state === "bad") return { file, entry: undefined, manual: file.why === "linked" };
  const before = file.state === "ok" ? file : EMPTY_CONFIG;
  const { outcome } = setCodexEntry(before, url);
  return {
    file,
    entry: codexEntryState(before.root),
    manual: outcome === "manual" || (outcome === "changed" && !isWritable(configPath)),
  };
}

function isWritable(configPath: string): boolean {
  try {
    assertPathSafe(configPath);
    return true;
  } catch {
    return false;
  }
}

/** The file changed between the read an edit was made from and its write. */
class CodexConfigChangedError extends Error {
  override readonly name = "CodexConfigChangedError";
  constructor() {
    super("Codex's config.toml changed while Tandem was updating it, so it was left alone");
  }
}

class CodexConfigUnreadableError extends Error {
  override readonly name = "CodexConfigUnreadableError";
  constructor() {
    super("Codex's config.toml could not be read");
  }
}

const REFUSALS = {
  "too-large": [ERROR_CODE_CONFIG_TOO_LARGE, "Codex's config.toml is too large for Tandem to edit"],
  malformed: [ERROR_CODE_CONFIG_MALFORMED, "Codex's config.toml is not valid TOML"],
} as const;

function refusal(configPath: string, why: CodexConfigProblem): Error {
  switch (why) {
    case "unsafe-path":
      return new PathRejectedError(configPath, "unc", "Codex's config.toml is on a network path");
    case "linked":
      return new PathRejectedError(
        configPath,
        "symlink",
        "Codex's config.toml or its folder is a link, which Tandem doesn't write through",
      );
    case "unreadable":
      return new CodexConfigUnreadableError();
    default: {
      const [reason, message] = REFUSALS[why];
      return new ConfigRefusalError(reason, message);
    }
  }
}

type UsableConfig = Exclude<CodexConfigFile, { state: "bad" }>;

function readForEdit(configPath: string): UsableConfig {
  const file = readCodexConfigFile(configPath);
  if (file.state === "bad") throw refusal(configPath, file.why);
  return file;
}

function assertUnchanged(configPath: string, before: UsableConfig): void {
  const now = readCodexConfigFile(configPath);
  const same =
    before.state === "ok"
      ? now.state === "ok" && now.bytes.equals(before.bytes)
      : now.state === "missing";
  if (!same) throw new CodexConfigChangedError();
}

async function editOnce(
  configPath: string,
  edit: (config: { text: string; root: Record<string, unknown> }) => CodexEdit,
  opts: CodexWriteOptions,
): Promise<{ outcome: CodexEdit["outcome"]; backupPath?: string }> {
  const before = readForEdit(configPath);
  const result = edit(before.state === "ok" ? before : EMPTY_CONFIG);
  if (result.outcome !== "changed") return { outcome: result.outcome };
  assertPathSafe(configPath, opts.allowedRoots ? { allowedRoots: opts.allowedRoots } : {});
  const backupPath = await replaceClientConfig(configPath, Buffer.from(result.text, "utf8"), {
    before: before.state === "ok" ? before.bytes : undefined,
    backupPrefix: CODEX_BACKUP_PREFIX,
    appDataDir: opts.appDataDir,
    createDir: false,
    assertUnchanged: () => assertUnchanged(configPath, before),
  });
  return { outcome: "changed", ...(backupPath ? { backupPath } : {}) };
}

async function editConfig(...args: Parameters<typeof editOnce>): ReturnType<typeof editOnce> {
  try {
    return await editOnce(...args);
  } catch (err) {
    if (!(err instanceof CodexConfigChangedError)) throw err;
    return editOnce(...args);
  }
}

/** Add Tandem's entry, or correct its address. Everything else stays. */
export async function applyCodexConfig(
  configPath: string,
  url: string,
  opts: CodexWriteOptions = {},
): Promise<CodexApplyResult> {
  const { outcome, backupPath } = await editConfig(
    configPath,
    (config) => setCodexEntry(config, url),
    opts,
  );
  if (outcome === "manual") {
    throw new ConfigRefusalError(
      ERROR_CODE_CONFIG_MANUAL_EDIT,
      "Codex's config.toml is written in a way Tandem won't change, so it was left alone. " +
        `Set url to ${url} under [mcp_servers.tandem] yourself`,
    );
  }
  const after = readCodexConfigFile(configPath);
  return {
    changed: outcome === "changed",
    ...(backupPath ? { backupPath } : {}),
    entry: after.state === "ok" ? codexEntryState(after.root) : undefined,
  };
}

/** Take Tandem's entry out, with every setting under it. */
export async function removeCodexTandemEntry(
  configPath: string,
  opts: CodexWriteOptions = {},
): Promise<CodexRemoveResult> {
  const { outcome, backupPath } = await editConfig(configPath, removeCodexEntry, opts);
  if (outcome === "manual") {
    throw new ConfigRefusalError(
      ERROR_CODE_CONFIG_MANUAL_REMOVE,
      `Remove the tandem entry under mcp_servers in ${path.basename(configPath)} yourself: ` +
        "it is written in a way Tandem won't change",
    );
  }
  return { changed: outcome === "changed", ...(backupPath ? { backupPath } : {}) };
}

/** {@link removeCodexTandemEntry} for uninstall: a file Tandem won't edit is
 * named, so the user can take the entry out. */
export async function removeCodexConfigEntryForScrub(
  configPath: string,
): Promise<RemoveEntriesResult> {
  try {
    const { changed } = await removeCodexTandemEntry(configPath);
    return changed ? { status: "removed", removed: ["tandem"] } : { status: "no-op" };
  } catch (err) {
    const refused =
      err instanceof ConfigRefusalError ||
      err instanceof PathRejectedError ||
      err instanceof CodexConfigUnreadableError;
    if (!refused) throw err;
    return { status: "left-in-place", left: [configPath] };
  }
}
