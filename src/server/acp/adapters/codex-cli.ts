import { type ExecFileOptions, execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Questions put to the user's Codex before it runs as an agent. What it prints
 * can quote the user's settings, so it is parsed and never shown or logged.
 */

/** `mcp list` asks each of the user's HTTP servers, and waits 5 s for a silent one. */
const QUESTION_TIMEOUT_MS = 20_000;

const run = promisify(execFile);

const CONFIG_ID = 2;
const CONFIG_REQUEST = [
  {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "tandem", title: "Tandem", version: "1" } },
  },
  { method: "initialized" },
  { id: CONFIG_ID, method: "config/read", params: { includeLayers: false } },
]
  .map((message) => `${JSON.stringify(message)}\n`)
  .join("");

export interface CodexCli {
  ask(...args: string[]): Promise<string>;
  /** The settings in effect once every layer is applied, managed ones too. */
  config(...args: string[]): Promise<Record<string, unknown>>;
}

function configIn(line: string): Record<string, unknown> | null {
  if (line.trim() === "") return null;
  const message = JSON.parse(line) as { id?: unknown; result?: { config?: unknown } } | null;
  if (message?.id !== CONFIG_ID) return null;
  const config = message.result?.config;
  if (!config || typeof config !== "object") throw new Error("no config in the answer");
  return config as Record<string, unknown>;
}

/** `opts` are the agent's own folder and environment, so it finds the same settings. */
export function codexCli(
  command: string,
  opts: Pick<ExecFileOptions, "cwd" | "env" | "signal">,
): CodexCli {
  const start = (args: string[]) =>
    run(command, args, {
      ...opts,
      timeout: QUESTION_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  return {
    ask: async (...args) => (await start(args)).stdout,
    config: async (...args) => {
      const answer = start([...args, "app-server"]);
      const { stdin, stdout } = answer.child;
      let pending = "";
      let found: Record<string, unknown> | null = null;
      let failure: unknown = null;
      stdout?.on("data", (chunk: Buffer | string) => {
        const lines = `${pending}${chunk}`.split("\n");
        pending = lines.pop() ?? "";
        try {
          for (const line of lines) found ??= configIn(line);
        } catch (err) {
          failure = err;
        }
        // It goes away when its input ends, answered or not.
        if (found || failure) stdin?.end();
      });
      // One that exits at once is reported by `answer`.
      stdin?.on("error", () => {});
      stdin?.write(CONFIG_REQUEST);
      await answer;
      if (failure || !found) throw failure ?? new Error("no answer");
      return found;
    },
  };
}
