import { readFileSync } from "node:fs";
import path from "node:path";

import { readOpencodePluginSource } from "../../cli/opencode-plugin-source.js";
import { opencodeConfigTarget } from "../../shared/integrations/client-config-paths.js";
import { lstatOrNull } from "../../shared/integrations/opencode-entry.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { assertPathSafe, pathRejectionReason } from "./path-safety.js";

/**
 * Finds and judges the plugin `opencode-plugin-file.ts` installs. Reads only,
 * and apart from it so that `tandem doctor` loads no writer.
 *
 * A link or a network path is refused, at OpenCode's folder, `plugins` and the
 * file. A link above those is followed if it stays in the home folder.
 */

const PLUGIN_NAME = "tandem-wake.js";
/** Beside the plugin: the user switched it off, so setup leaves it out. OpenCode loads no `.off`. */
const OFF_NAME = "tandem-wake.off";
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

export function opencodePluginPath(configPath: string): string {
  return path.join(path.dirname(configPath), "plugins", PLUGIN_NAME);
}

export function opencodePluginOffPath(configPath: string): string {
  return path.join(path.dirname(configPath), "plugins", OFF_NAME);
}

/** The port in a `ws:` or `http:` address on 127.0.0.1, else null. */
export function loopbackPort(address: string | null): number | null {
  const digits = /^(?:ws|http):\/\/127\.0\.0\.1:(\d{1,5})(?:\/|$)/.exec(address ?? "")?.[1];
  const port = Number(digits);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

export function pluginFor(port: number): string {
  const source = readOpencodePluginSource();
  const line = `const WAKE_URL = "ws://127.0.0.1:${port}/api/wake?for=opencode";`;
  if (!OURS.test(source) || !ADDRESS_LINE.test(source)) {
    throw new Error("Tandem's copy of the OpenCode plugin is damaged");
  }
  return source.replace(ADDRESS_LINE, () => line);
}

export const versionOf = (text: string): number | null => {
  const version = OURS.exec(text)?.[1];
  return version === undefined ? null : Number(version);
};

type Found = { text: string } | { missing: true } | { refused: string };

/** The installed file, if it is one Tandem may read. */
export function readPlugin(configPath: string, allowedRoots?: string[]): Found {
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

export function judge(found: Found, wanted: string): OpencodePluginState {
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

/** OpenCode's config path, or null when its root is a network or device path. */
export function screenedOpencodeConfigPath(homeOverride?: string): string | null {
  const target = opencodeConfigTarget({ homeOverride });
  const unsafe =
    rejectUnsafeWindowsPrefix(target.screenInput) ?? rejectUnsafeWindowsPrefix(target.path);
  return unsafe === null ? target.path : null;
}
