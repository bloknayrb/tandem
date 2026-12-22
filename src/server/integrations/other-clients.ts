import type {
  DetectedTarget,
  DetectOptions,
  LeafRefusedCallback,
  RemoveEntriesResult,
  TargetKind,
} from "./apply.js";
import { detectCodexTargets, removeCodexConfigEntryForScrub } from "./codex-config.js";
import {
  detectOpencodeTargets,
  removeOpencodeConfigEntryForScrub,
  rotateOpencodeToken,
} from "./opencode-config.js";

/**
 * The assistants that are not Claude. Each keeps its MCP servers in a file of
 * its own shape, so `apply.ts`, which knows Claude's `mcpServers`, sends them here.
 */
export type OtherClientKind = Exclude<TargetKind, "claude-code" | "claude-desktop">;

export type OtherClientTarget = DetectedTarget & { kind: OtherClientKind };

export const isOtherClient = <T extends { kind: TargetKind }>(
  target: T,
): target is T & { kind: OtherClientKind } =>
  target.kind !== "claude-code" && target.kind !== "claude-desktop";

export function detectOtherClients(
  opts: DetectOptions,
  onLeafRefused?: LeafRefusedCallback,
): DetectedTarget[] {
  return [...detectOpencodeTargets(opts, onLeafRefused), ...detectCodexTargets(opts)];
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
  if (target.kind === "codex") return "tokenless";
  return (await rotateOpencodeToken(target.configPath, url, token)) ? "updated" : "unconnected";
}
