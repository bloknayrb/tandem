import { opencodeConfigTarget } from "../shared/integrations/client-config-paths.js";
import type { OpencodeCliPresence } from "../shared/integrations/contract.js";
import {
  detectOpencodeCli,
  isOpencodeBareNameLaunchable,
} from "../shared/integrations/detect-opencode-cli.js";
import { readOpencodeTandemEntry } from "../shared/integrations/opencode-entry.js";

/**
 * Pure filesystem-only `tandem doctor` checks for OpenCode (ADR-060).
 * Zero child spawns — respects `doctor-no-probe.test.ts` and
 * `doctor-spawn-allowlist.test.ts`.
 */

export interface OpencodeDoctorOutcome {
  status: "pass" | "warn";
  message: string;
  fix?: string;
  data?: Record<string, unknown>;
}

/** Evaluate OpenCode CLI presence (silent when not installed and no config present). */
export function evaluateOpencodeCli(
  presence: OpencodeCliPresence,
  bareNameLaunchable = true,
  configPresent = false,
): OpencodeDoctorOutcome | null {
  if (presence === "NOT_INSTALLED") {
    if (!configPresent) return null;
    return {
      status: "warn",
      message: "OpenCode CLI: not found on PATH (opencode.json exists)",
      fix: "Install OpenCode from https://opencode.ai/install or ensure `opencode` is on PATH",
      data: { presence, bareNameLaunchable },
    };
  }
  if (presence === "INSTALLED_ON_PATH" && !bareNameLaunchable) {
    return {
      status: "warn",
      message: "OpenCode CLI: found only as a Windows script shim (.cmd/.bat/.ps1)",
      fix: "Install the native OpenCode binary (.exe) so Tandem can launch `opencode acp` directly",
      data: { presence, bareNameLaunchable },
    };
  }
  if (presence === "INSTALLED_NOT_ON_PATH") {
    return {
      status: "warn",
      message: "OpenCode CLI: installed in ~/.opencode/bin but not on PATH",
      fix: "Add ~/.opencode/bin to PATH and open a new terminal",
      data: { presence, bareNameLaunchable },
    };
  }
  return {
    status: "pass",
    message: "OpenCode CLI: found on PATH",
    data: { presence, bareNameLaunchable },
  };
}

/** Run the pure-fs OpenCode CLI check. */
export function checkOpencodeCliOutcome(homeOverride?: string): OpencodeDoctorOutcome | null {
  const target = opencodeConfigTarget({ homeOverride });
  const cfg = readOpencodeTandemEntry(target.path, target.screenInput);
  const configPresent = cfg.status !== "missing";
  const presence = detectOpencodeCli(
    homeOverride !== undefined ? { homeOverride, pathOverride: "" } : undefined,
  );
  const launchable = isOpencodeBareNameLaunchable(
    homeOverride !== undefined ? { homeOverride, pathOverride: "" } : undefined,
  );
  return evaluateOpencodeCli(presence, launchable, configPresent);
}

/** Run the pure-fs OpenCode MCP config check (`opencode.json`). */
export function checkOpencodeMcpConfigOutcome(homeOverride?: string): OpencodeDoctorOutcome | null {
  const target = opencodeConfigTarget({ homeOverride });
  const res = readOpencodeTandemEntry(target.path, target.screenInput);
  const presence = detectOpencodeCli(
    homeOverride !== undefined ? { homeOverride, pathOverride: "" } : undefined,
  );

  if (res.status === "missing") {
    if (presence === "NOT_INSTALLED") return null;
    return {
      status: "warn",
      message: "OpenCode MCP config: opencode.json not found",
      fix: "Run `tandem setup --apply --target=opencode` (or configure in the Setup Wizard)",
      data: { status: res.status },
    };
  }
  if (res.status !== "ok") {
    return {
      status: "warn",
      message: `OpenCode MCP config: ${res.errorMessage ?? `could not be read (${res.status})`}`,
      fix: "Check that the file is a valid JSON object (not a symlink or oversized file)",
      data: { status: res.status },
    };
  }
  if (res.disabled) {
    return {
      status: "warn",
      message: "OpenCode MCP config: the Tandem entry is switched off (enabled: false)",
      fix: 'Remove `"enabled": false` from the `tandem` entry in OpenCode\'s config',
      data: { status: "ok", configured: true, disabled: true },
    };
  }
  if (!res.tandemEntry && res.manualEditFile) {
    return {
      status: "warn",
      message:
        res.manualEditFile === "opencode.jsonc"
          ? "OpenCode MCP config: the Tandem entry in opencode.jsonc is not one OpenCode can use"
          : "OpenCode MCP config: no Tandem MCP entry, and opencode.json has comments",
      fix:
        res.manualEditFile === "opencode.jsonc"
          ? "Remove the `tandem` entry from opencode.jsonc, then run `tandem setup --apply --target=opencode` (Tandem never edits that file)"
          : "Run `tandem setup --apply --target=opencode` to see the entry to add by hand (Tandem would delete the comments)",
      data: { status: "ok", configured: false, manualEditFile: res.manualEditFile },
    };
  }
  if (!res.tandemEntry) {
    return {
      status: "warn",
      message: "OpenCode MCP config: no Tandem MCP entry in opencode.json",
      fix: "Run `tandem setup --apply --target=opencode` (or configure in the Setup Wizard)",
      data: { status: "ok", configured: false },
    };
  }
  return {
    status: "pass",
    message: "OpenCode MCP config: Tandem entry present",
    data: { status: "ok", configured: true },
  };
}
