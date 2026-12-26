import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { promisify } from "node:util";

import { opencodeFinishInstallCommand } from "../../../shared/integrations/contract.js";
import { resolveOpencodeLaunch } from "../../../shared/integrations/detect-opencode-cli.js";
import { isPlainArguments } from "../../sessions/acp-tool-gate.js";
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

/** 1.x sends a tool's key as `title`, 2.x as `name` too. */
function tandemTool(call: { title?: string; name?: string }, serverName: string): string | null {
  const key = call.name ?? call.title ?? "";
  const prefix = `${serverName}_`;
  return key.startsWith(prefix) ? key.slice(prefix.length) : null;
}

/** Arguments OpenCode has really sent. It announces a call with `{}` first. */
function sentArguments(raw: unknown, running: boolean): Record<string, unknown> | undefined {
  if (!isPlainArguments(raw)) return undefined;
  return running || Object.keys(raw).length > 0 ? raw : undefined;
}

/**
 * With any plugin, also Tandem's own wake plugin, OpenCode 1.x downloads helper
 * files at its first start and answers nothing until it has them: 93 s and over
 * 180 s seen; offline it gives up after about 70 s. Stopped too early, it starts
 * the download again.
 */
const FIRST_ANSWER_MS = 5 * 60_000;

const readCall: AcpAgentAdapter["readCall"] = (update, before, serverName) => {
  // 1.x puts a description where the tool's key was once the call has run.
  const title = before?.title ?? update.title;
  const name = before?.name ?? update.name;
  return {
    title,
    name,
    tool: tandemTool({ title, name }, serverName),
    // Where OpenCode sends a call to a tool it does not offer.
    harmless: (name ?? title) === "invalid",
    args: sentArguments(update.rawInput, update.status === "in_progress") ?? before?.args,
  };
};

export function createOpenCodeAdapter(opts: OpenCodeAdapterOptions = {}): AcpAgentAdapter {
  const override = opts.launchOverride;
  return {
    kind: "opencode",
    resolveLaunch: override
      ? async (ctx) => ({ ok: true, ...override, ...environment(ctx) })
      : resolveLaunch,
    firstAnswerMs: FIRST_ANSWER_MS,
    projectFiles: [".opencode", "opencode.json", "opencode.jsonc"],
    // The limits are an agent profile with a name of this run's own, and
    // OpenCode reports the profile a session runs under as its mode.
    limitedMode: (ctx) => ctx.agentName,
    readCall,
    // 1.x may ask before it has sent the arguments, and repeats none then.
    readRequest: ({ toolCall }, _known, serverName) => ({
      tool: tandemTool(toolCall, serverName),
      args: sentArguments(toolCall.rawInput, false),
    }),
    classifyExit: (stderrTail) => (needsSignIn(stderrTail) ? "auth-required" : "crashed"),
    classifyTurnError: classifyOpencodeError,
    modelRetry: opencodeRetry,
  };
}
