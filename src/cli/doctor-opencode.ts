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
  if (res.jsoncBlocking) {
    return {
      status: "warn",
      message: "OpenCode MCP config: opencode.jsonc with comments blocks automatic updates",
      fix: "Add Tandem's remote MCP entry to opencode.jsonc manually to preserve comments",
      data: { status: res.status, jsoncBlocking: true },
    };
  }
  if (res.status !== "ok") {
    return {
      status: "warn",
      message: `OpenCode MCP config: could not read opencode.json (${res.status})`,
      fix: "Check that opencode.json is a valid JSON object (not a symlink or oversized file)",
      data: { status: res.status },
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
    message: "OpenCode MCP config: Tandem entry present in opencode.json",
    data: { status: "ok", configured: true },
  };
}
