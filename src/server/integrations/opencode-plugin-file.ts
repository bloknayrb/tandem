import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { readOpencodePluginSource } from "../../cli/opencode-plugin-source.js";
import { opencodeConfigTarget } from "../../shared/integrations/client-config-paths.js";
import { lstatOrNull } from "../../shared/integrations/opencode-entry.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { withTransientRenameRetry } from "./backup.js";
import { assertPathSafe, pathRejectionReason } from "./path-safety.js";

/**
 * Installs, checks and removes the plugin that wakes an OpenCode the user
 * opened (#2764): `<OpenCode config folder>/plugins/tandem-wake.js`.
 *
 * It is code that OpenCode runs, so:
 * - only setup writes it (`tandem setup --apply`, the wizard's Apply). Nothing
 *   refreshes it at start-up; `tandem doctor` says when it is old.
 * - a file without our first line is the user's and is never written or removed.
 * - a link or a network path is refused, at the folder, `plugins` and the file.
 * - the one line that varies, the wake address, is built from an integer port.
 *   It never comes from the user's MCP entry, which may name another computer.
 */

const PLUGIN_NAME = "tandem-wake.js";
const OURS = /^\/\/ Tandem wake plugin, version (\d+)\./;
const ADDRESS_LINE = /^const WAKE_URL = "[^"\n]*";$/m;
const MAX_PLUGIN_BYTES = 256 * 1024;

export type OpencodePluginState =
  | { state: "missing" | "current" | "older" }
  /** The version Tandem ships, with another address or edited by hand. */
  | { state: "changed" }
  | { state: "newer"; addressMatches: boolean }
  | { state: "not-ours" }
  | { state: "refused"; reason: string };

export type OpencodePluginOutcome =
  | { result: "installed" | "removed" | "unchanged" }
  | { result: "left"; reason: string };

export function opencodePluginPath(configPath: string): string {
  return path.join(path.dirname(configPath), "plugins", PLUGIN_NAME);
}

/** The port in a `ws:` or `http:` address on 127.0.0.1, else null. */
export function loopbackPort(address: string | null): number | null {
  const digits = /^(?:ws|http):\/\/127\.0\.0\.1:(\d{1,5})(?:\/|$)/.exec(address ?? "")?.[1];
  const port = Number(digits);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function pluginFor(port: number): string {
  const source = readOpencodePluginSource();
  const line = `const WAKE_URL = "ws://127.0.0.1:${port}/api/wake";`;
  if (!OURS.test(source) || !ADDRESS_LINE.test(source)) {
    throw new Error("Tandem's copy of the OpenCode plugin is damaged");
  }
  return source.replace(ADDRESS_LINE, () => line);
}

const versionOf = (text: string): number | null => {
  const version = OURS.exec(text)?.[1];
  return version === undefined ? null : Number(version);
};

type Found = { text: string } | { missing: true } | { refused: string };

/** Read the file without following a link or touching a network path. */
function readPlugin(configPath: string, allowedRoots?: string[]): Found {
  const file = opencodePluginPath(configPath);
  const unsafe = rejectUnsafeWindowsPrefix(file);
  if (unsafe !== null) return { refused: unsafe };
  try {
    let st: ReturnType<typeof lstatOrNull> = null;
    for (const step of [path.dirname(configPath), path.dirname(file), file]) {
      st = lstatOrNull(step);
      if (!st) break;
      if (st.isSymbolicLink()) return { refused: `${step} is a link` };
    }
    assertPathSafe(file, allowedRoots ? { allowedRoots } : undefined);
    if (!st) return { missing: true };
    if (!st.isFile()) return { refused: `${file} is not a file` };
    if (st.size > MAX_PLUGIN_BYTES) return { text: "" };
    return { text: readFileSync(file, "utf-8") };
  } catch (err) {
    return { refused: pathRejectionReason(err) };
  }
}

function judge(found: Found, wanted: string): OpencodePluginState {
  if ("missing" in found) return { state: "missing" };
  if ("refused" in found) return { state: "refused", reason: found.refused };
  const version = versionOf(found.text);
  if (version === null) return { state: "not-ours" };
  const shipped = versionOf(wanted) ?? 0;
  if (version > shipped) {
    const line = ADDRESS_LINE.exec(wanted)?.[0] ?? "";
    return { state: "newer", addressMatches: found.text.includes(line) };
  }
  if (version < shipped) return { state: "older" };
  return { state: found.text === wanted ? "current" : "changed" };
}

/** What is installed, compared with what setup would install for `port`. Reads only. */
export function inspectOpencodePlugin(
  configPath: string,
  port: number,
  allowedRoots?: string[],
): OpencodePluginState {
  return judge(readPlugin(configPath, allowedRoots), pluginFor(port));
}

/** Why an install leaves what it found, or null to write. */
function reasonToLeave(state: OpencodePluginState, file: string): string | null {
  switch (state.state) {
    case "not-ours":
      return `${file} is not Tandem's file`;
    case "refused":
      return state.reason;
    case "newer":
      return state.addressMatches
        ? null
        : `${file} is from a newer Tandem and names another address; delete it and run setup again`;
    default:
      return null;
  }
}

/** Put the plugin in place. Throws only on a failed write; a refusal is a result. */
export async function installOpencodePlugin(
  configPath: string,
  port: number,
  allowedRoots?: string[],
): Promise<OpencodePluginOutcome> {
  const file = opencodePluginPath(configPath);
  const wanted = pluginFor(port);
  const look = () => judge(readPlugin(configPath, allowedRoots), wanted);

  const before = look();
  const reason = reasonToLeave(before, file);
  if (reason !== null) return { result: "left", reason };
  if (before.state === "current" || before.state === "newer") return { result: "unchanged" };

  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // A name OpenCode does not load.
  const tmp = path.join(path.dirname(file), `.tandem-wake-${randomBytes(8).toString("hex")}.tmp`);
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(wanted, "utf-8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (look().state !== before.state) {
      throw new Error(`${file} changed while Tandem was updating it, so it was left alone`);
    }
    await withTransientRenameRetry(() => rename(tmp, file));
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return { result: "installed" };
}

/** Remove the plugin if it is ours, whatever its version. Throws on a failed delete. */
export async function removeOpencodePlugin(
  configPath: string,
  allowedRoots?: string[],
): Promise<OpencodePluginOutcome> {
  const found = readPlugin(configPath, allowedRoots);
  if ("missing" in found) return { result: "unchanged" };
  const file = opencodePluginPath(configPath);
  if ("refused" in found) return { result: "left", reason: found.refused };
  if (versionOf(found.text) === null) {
    return { result: "left", reason: `${file} is not Tandem's file` };
  }
  await unlink(file);
  return { result: "removed" };
}

/** OpenCode's config path, or null when its root is a network or device path. */
export function screenedOpencodeConfigPath(homeOverride?: string): string | null {
  const target = opencodeConfigTarget({ homeOverride });
  const unsafe =
    rejectUnsafeWindowsPrefix(target.screenInput) ?? rejectUnsafeWindowsPrefix(target.path);
  return unsafe === null ? target.path : null;
}

/** `tandem --uninstall-scrub`'s step. Runs whether or not the config still has
 * our entry. Returns the failure count; a file left alone is a warning. */
export async function scrubOpencodePlugin(
  logger: { info(line: string): void; warn(line: string): void; error(line: string): void },
  homeOverride?: string,
): Promise<number> {
  const configPath = screenedOpencodeConfigPath(homeOverride);
  if (configPath === null) {
    logger.warn("left OpenCode's folder untouched (network or device path)");
    return 0;
  }
  const file = opencodePluginPath(configPath);
  try {
    const outcome = await removeOpencodePlugin(
      configPath,
      homeOverride === undefined ? undefined : [homeOverride],
    );
    if (outcome.result === "removed") logger.info(`removed ${file}`);
    if (outcome.result === "left") logger.warn(`left ${file} untouched (${outcome.reason})`);
    return 0;
  } catch (err) {
    logger.error(`failed to remove ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
