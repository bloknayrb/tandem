import type { OtherClientKind } from "../../shared/integrations/contract.js";
import type {
  DetectedTarget,
  DetectOptions,
  LeafRefusedCallback,
  RemoveEntriesResult,
} from "./apply.js";
import {
  detectCodexTargets,
  inspectCodexConfig,
  removeCodexConfigEntryForScrub,
} from "./codex-config.js";
import {
  detectOpencodeTargets,
  removeOpencodeConfigEntryForScrub,
  rotateOpencodeToken,
} from "./opencode-config.js";

/**
 * The assistants that are not Claude. Each keeps its MCP servers in a file of
 * its own shape, so `apply.ts`, which knows Claude's `mcpServers`, sends them here.
 */
export type OtherClientTarget = DetectedTarget & { kind: OtherClientKind };

export function detectOtherClients(
  opts: DetectOptions,
  onLeafRefused?: LeafRefusedCallback,
): DetectedTarget[] {
  return [
    ...detectOpencodeTargets(opts, onLeafRefused),
    ...detectCodexTargets(opts, onLeafRefused),
  ];
}

export function removeOtherClientEntry(target: OtherClientTarget): Promise<RemoveEntriesResult> {
  return target.kind === "opencode"
    ? removeOpencodeConfigEntryForScrub(target.configPath)
    : removeCodexConfigEntryForScrub(target.configPath);
}

/** `unconnected`: no Tandem entry to update. `tokenless`: the entry never holds
 * a token. A rotation changes neither. */
export async function rotateOtherClient(
  target: OtherClientTarget,
  url: string,
  token: string | null,
): Promise<"updated" | "unconnected" | "tokenless"> {
  if (target.kind === "codex") {
    return inspectCodexConfig(target.configPath, url).entry ? "tokenless" : "unconnected";
  }
  return (await rotateOpencodeToken(target.configPath, url, token)) ? "updated" : "unconnected";
}
