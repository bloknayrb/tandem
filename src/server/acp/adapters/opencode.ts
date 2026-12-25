import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { promisify } from "node:util";

import { TANDEM_ACP_HANDLE_HEADER } from "../../../shared/acp/contract.js";
import { opencodeFinishInstallCommand } from "../../../shared/integrations/contract.js";
import { resolveOpencodeLaunch } from "../../../shared/integrations/detect-opencode-cli.js";
import { classifyOpencodeError, needsSignIn, opencodeRetry } from "./opencode-errors.js";
import { opencodeArgs, opencodeEnv } from "./opencode-policy.js";
import type { AcpAgentAdapter, AcpLaunchResolution, AcpSpawnContext } from "./types.js";

/** OpenCode over ACP (ADR-060), checked against 1.19.6 and 2.6.6. */

const VERSION_TIMEOUT_MS = 15_000;

const run = promisify(execFile);
let lastVersion: { key: string; text: string } | undefined;

/** What `opencode --version` prints, asked once per installed file. */
async function readVersion(
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<string> {
  const key = `${command}\n${statSync(command).mtimeMs}`;
  if (lastVersion?.key === key) return lastVersion.text;
  const { stdout } = await run(command, ["--version"], {
    ...opts,
    timeout: VERSION_TIMEOUT_MS,
    windowsHide: true,
  });
  lastVersion = { key, text: stdout };
  return stdout;
}

export interface OpenCodeAdapterOptions {
  /** Tests only: a stand-in program, with the limits' environment kept. */
  launchOverride?: { command: string; args: string[] };
}

function environment(ctx: AcpSpawnContext): { env: NodeJS.ProcessEnv; secrets: string[] } {
  const password = randomBytes(24).toString("hex");
  return { env: opencodeEnv(ctx, password), secrets: [password] };
}

async function resolveLaunch(ctx: AcpSpawnContext): Promise<AcpLaunchResolution> {
  const found = resolveOpencodeLaunch({ opencodeCmdOverride: process.env.TANDEM_OPENCODE_CMD });
  if (found.command === null) {
    if (found.unfinishedInstall) {
      return {
        ok: false,
        code: "install-unfinished",
        detail: `In a terminal, run: ${opencodeFinishInstallCommand(found.unfinishedInstall)}`,
      };
    }
    return found.knownUnstartable
      ? {
          ok: false,
          code: "cli-unusable",
          detail:
            "OpenCode was found only as a Windows script shim (.cmd/.bat/.ps1); install the native .exe binary.",
        }
      : {
          ok: false,
          code: "cli-missing",
          detail: "OpenCode CLI was not found on PATH or in ~/.opencode/bin.",
        };
  }
  const { env, secrets } = environment(ctx);
  let version: string;
  try {
    version = await readVersion(found.command, { cwd: ctx.workdir, env });
  } catch {
    return { ok: false, code: "cli-unusable", detail: "OpenCode did not report its version." };
  }
  const args = opencodeArgs(version);
  if (args === null) {
    return {
      ok: false,
      code: "unsupported-version",
      detail: "This OpenCode is not a version Tandem can run. Tandem works with 1.x and 2.x.",
    };
  }
  return { ok: true, command: found.command, args, env, secrets };
}

export function createOpenCodeAdapter(opts: OpenCodeAdapterOptions = {}): AcpAgentAdapter {
  const override = opts.launchOverride;
  return {
    kind: "opencode",
    displayName: "OpenCode",
    resolveLaunch: override
      ? async (ctx) => ({ ok: true, ...override, ...environment(ctx) })
      : resolveLaunch,
    projectFiles: [".opencode", "opencode.json", "opencode.jsonc"],
    // The limits are an agent profile with a name of this run's own, and
    // OpenCode reports the profile a session runs under as its mode.
    limitsApply: ({ sessionUpdate, currentModeId, configOptions }, ctx) => {
      const profile =
        sessionUpdate === "current_mode_update"
          ? currentModeId
          : configOptions?.find((o) => o.id === "mode")?.currentValue;
      return profile === undefined ? undefined : profile === ctx.agentName;
    },
    mcpServer: (ctx) => ({
      type: "http",
      name: ctx.serverName,
      url: ctx.mcpUrl,
      headers: [{ name: TANDEM_ACP_HANDLE_HEADER, value: ctx.acpHandle }],
    }),
    tandemTool: ({ title, name }, serverName) => {
      const key = name ?? title ?? "";
      const prefix = `${serverName}_`;
      return key.startsWith(prefix) ? key.slice(prefix.length) : null;
    },
    // Where OpenCode sends a call to a tool it does not offer.
    isHarmlessTool: ({ title, name }) => (name ?? title) === "invalid",
    classifyExit: (stderrTail) => (needsSignIn(stderrTail) ? "auth-required" : "crashed"),
    classifyTurnError: classifyOpencodeError,
    modelRetry: opencodeRetry,
  };
}
