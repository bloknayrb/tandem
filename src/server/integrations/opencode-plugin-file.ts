import { randomBytes } from "node:crypto";
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { lstatOrNull } from "../../shared/integrations/opencode-entry.js";
import { flushHandle } from "../file-io/flush-unsupported.js";
import { withTransientRenameRetry } from "./backup.js";
import {
  judge,
  type OpencodePluginState,
  opencodePluginOffPath,
  opencodePluginPath,
  pluginFor,
  readPlugin,
  screenedOpencodeConfigPath,
  versionOf,
} from "./opencode-plugin-read.js";

/**
 * Installs and removes the plugin that wakes an OpenCode the user
 * opened (#2764): `<OpenCode config folder>/plugins/tandem-wake.js`.
 *
 * It is code that OpenCode runs, so:
 * - only setup writes it (`tandem setup --apply`, the wizard's Apply). Nothing
 *   refreshes it at start-up; `tandem doctor` says when it is old.
 * - a file without our first line is the user's and is never written or removed.
 * - a link or a network path is refused, at the folder, `plugins` and the file.
 * - once the user has switched it off (`tandem-wake.off` beside it), only
 *   `--with-opencode-wake` or a removal and a new connection brings it back.
 * - the one line that varies, the wake address, is built from an integer port.
 *   It never comes from the user's MCP entry, which may name another computer.
 */

const OFF_NOTE =
  "Tandem's plugin that wakes OpenCode is switched off, so Tandem's setup leaves it out.\n" +
  "To let setup add it again, delete this file.\n";

export type OpencodePluginOutcome =
  | { result: "installed" | "removed" | "unchanged" | "off" }
  | { result: "left"; reason: string };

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
  const off = opencodePluginOffPath(configPath);
  if (before.state === "missing" && lstatOrNull(off) !== null) return { result: "off" };
  if (before.state === "current" || before.state === "newer") return { result: "unchanged" };

  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // A name OpenCode does not load.
  const tmp = path.join(path.dirname(file), `.tandem-wake-${randomBytes(8).toString("hex")}.tmp`);
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(wanted, "utf-8");
      await flushHandle(handle);
    } finally {
      await handle.close();
    }
    const recheck = async () => {
      if (look().state !== before.state) {
        throw new Error(`${file} changed while Tandem was updating it, so it was left alone`);
      }
    };
    await recheck();
    await withTransientRenameRetry(() => rename(tmp, file), { beforeRetry: recheck });
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return { result: "installed" };
}

/** Remove the plugin if it is ours, and forget that it was switched off. */
export async function removeOpencodePlugin(
  configPath: string,
  allowedRoots?: string[],
): Promise<OpencodePluginOutcome> {
  const outcome = await deletePlugin(configPath, allowedRoots);
  if (outcome.result !== "left") await forgetOpencodePluginOff(configPath, allowedRoots);
  return outcome;
}

/** `--without-opencode-wake`: remove the plugin, and leave a note so that a later
 * setup does not bring it back. */
export async function switchOffOpencodePlugin(
  configPath: string,
  allowedRoots?: string[],
): Promise<OpencodePluginOutcome> {
  const outcome = await deletePlugin(configPath, allowedRoots);
  if (outcome.result === "left") return outcome;
  const off = opencodePluginOffPath(configPath);
  await mkdir(path.dirname(off), { recursive: true, mode: 0o700 });
  try {
    await writeFile(off, OFF_NOTE, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return outcome;
}

/** `--with-opencode-wake`: let the next install add the plugin again. */
export async function forgetOpencodePluginOff(
  configPath: string,
  allowedRoots?: string[],
): Promise<void> {
  if ("refused" in readPlugin(configPath, allowedRoots)) return;
  const off = opencodePluginOffPath(configPath);
  if (lstatOrNull(off) !== null) await unlink(off);
}

/** Delete the plugin if it is ours, whatever its version. Throws on a failed delete. */
async function deletePlugin(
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
