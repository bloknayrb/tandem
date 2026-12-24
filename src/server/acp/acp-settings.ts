import path from "node:path";

import type { AcpSettings, AcpSettingsPatch, AcpStartMode } from "../../shared/acp/contract.js";
import { atomicWriteConfigFile, readBoundedJsonFileSync } from "../integrations/storage.js";
import { resolveAppDataDir } from "../platform.js";

/**
 * Persisted ACP settings (`<app-data>/acp-settings.json`, ADR-060).
 * Start mode (`auto` | `on-click` | `off`) and idle timeout, kept apart from
 * Claude's `launcher-settings.json`.
 */

export const ACP_SETTINGS_FILE_NAME = "acp-settings.json";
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

export function acpSettingsPath(baseDir: string = resolveAppDataDir()): string {
  return path.join(baseDir, ACP_SETTINGS_FILE_NAME);
}

function isStartMode(v: unknown): v is AcpStartMode {
  return v === "auto" || v === "on-click" || v === "off";
}

function clampIdleTimeout(v: unknown, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(MIN_ACP_IDLE_TIMEOUT_MS, Math.min(MAX_ACP_IDLE_TIMEOUT_MS, Math.round(v)));
}

export function readAcpSettings(baseDir: string = resolveAppDataDir()): AcpSettings {
  const parsed = readBoundedJsonFileSync(acpSettingsPath(baseDir), MAX_BYTES);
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

export async function updateAcpSettings(
  patch: AcpSettingsPatch,
  baseDir: string = resolveAppDataDir(),
): Promise<AcpSettings> {
  const prev = readAcpSettings(baseDir);
  const next: AcpSettings = {
    startMode: isStartMode(patch.startMode) ? patch.startMode : prev.startMode,
    idleTimeoutMs:
      patch.idleTimeoutMs !== undefined
        ? clampIdleTimeout(patch.idleTimeoutMs, prev.idleTimeoutMs)
        : prev.idleTimeoutMs,
  };
  const disk = { version: ACP_SETTINGS_VERSION, ...next };
  await atomicWriteConfigFile(acpSettingsPath(baseDir), `${JSON.stringify(disk, null, 2)}\n`);
  return next;
}

export interface AcpSettingsStore {
  read(): AcpSettings;
  update(patch: AcpSettingsPatch): Promise<AcpSettings>;
}

/** The settings, read from disk once: nothing else writes that file. */
export function createAcpSettingsStore(baseDir: string = resolveAppDataDir()): AcpSettingsStore {
  let current = readAcpSettings(baseDir);
  return {
    read: () => current,
    update: async (patch) => {
      current = await updateAcpSettings(patch, baseDir);
      return current;
    },
  };
}
