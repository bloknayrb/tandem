import path from "node:path";

import type {
  AcpAgentKind,
  AcpSettings,
  AcpSettingsPatch,
  AcpStartMode,
} from "../../shared/acp/contract.js";
import { atomicWriteConfigFile, readBoundedJsonFileSync } from "../integrations/storage.js";
import { resolveAppDataDir } from "../platform.js";

/**
 * Persisted ACP settings (`<app-data>/acp-settings*.json`, ADR-060).
 * Start mode (`auto` | `on-click` | `off`) and idle timeout, kept apart from
 * Claude's `launcher-settings.json`.
 */

/** One file per agent: "Off" for one says nothing about the other. */
const SETTINGS_FILES: Record<AcpAgentKind, string> = {
  opencode: "acp-settings.json",
  codex: "acp-settings-codex.json",
};
const ACP_SETTINGS_VERSION = 1;
const MAX_BYTES = 8192;
export const DEFAULT_ACP_IDLE_TIMEOUT_MS = 15 * 60_000;
export const MIN_ACP_IDLE_TIMEOUT_MS = 60_000;
export const MAX_ACP_IDLE_TIMEOUT_MS = 24 * 60 * 60_000;

export function defaultAcpSettings(): AcpSettings {
  return {
    startMode: "auto",
    idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
  };
}

function settingsPath(baseDir: string, agent: AcpAgentKind): string {
  return path.join(baseDir, SETTINGS_FILES[agent]);
}

function isStartMode(v: unknown): v is AcpStartMode {
  return v === "auto" || v === "on-click" || v === "off";
}

function clampIdleTimeout(v: unknown, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(MIN_ACP_IDLE_TIMEOUT_MS, Math.min(MAX_ACP_IDLE_TIMEOUT_MS, Math.round(v)));
}

function readSettings(baseDir: string, agent: AcpAgentKind): AcpSettings {
  const parsed = readBoundedJsonFileSync(settingsPath(baseDir, agent), MAX_BYTES);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return defaultAcpSettings();
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.version !== ACP_SETTINGS_VERSION) return defaultAcpSettings();
  const base = defaultAcpSettings();
  return {
    startMode: isStartMode(rec.startMode) ? rec.startMode : base.startMode,
    idleTimeoutMs: clampIdleTimeout(rec.idleTimeoutMs, base.idleTimeoutMs),
  };
}

function patched(prev: AcpSettings, patch: AcpSettingsPatch): AcpSettings {
  return {
    startMode: isStartMode(patch.startMode) ? patch.startMode : prev.startMode,
    idleTimeoutMs:
      patch.idleTimeoutMs !== undefined
        ? clampIdleTimeout(patch.idleTimeoutMs, prev.idleTimeoutMs)
        : prev.idleTimeoutMs,
  };
}

export interface AcpSettingsStore {
  read(): AcpSettings;
  update(patch: AcpSettingsPatch): Promise<AcpSettings>;
}

/** The settings of the agent `agentNow` names at that moment, each read from
 *  disk once: nothing else writes those files. */
export function createAcpSettingsStore(
  agentNow: () => AcpAgentKind,
  baseDir: string = resolveAppDataDir(),
): AcpSettingsStore {
  const known = new Map<AcpAgentKind, AcpSettings>();
  const read = (agent = agentNow()): AcpSettings => {
    const settings = known.get(agent) ?? readSettings(baseDir, agent);
    known.set(agent, settings);
    return settings;
  };
  return {
    read: () => read(),
    update: async (patch) => {
      const agent = agentNow();
      const next = patched(read(agent), patch);
      const disk = { version: ACP_SETTINGS_VERSION, ...next };
      await atomicWriteConfigFile(
        settingsPath(baseDir, agent),
        `${JSON.stringify(disk, null, 2)}\n`,
      );
      known.set(agent, next);
      return next;
    },
  };
}
