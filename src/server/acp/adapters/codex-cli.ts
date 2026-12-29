import { type ExecFileOptions, execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Questions put to the user's Codex before it runs as an agent. What it prints
 * can quote the user's settings, so it is parsed and never shown or logged.
 */

/** `mcp list` asks each of the user's HTTP servers, and waits 5 s for a silent one. */
const QUESTION_TIMEOUT_MS = 20_000;

const run = promisify(execFile);

/** For a Codex that says nothing to the second question. */
const REQUIREMENTS_WAIT_MS = 3_000;
const CONFIG_ID = 2;
const REQUIREMENTS_ID = 3;
const CONFIG_REQUEST = [
  {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "tandem", title: "Tandem", version: "1" } },
  },
  { method: "initialized" },
  { id: CONFIG_ID, method: "config/read", params: { includeLayers: false } },
  { id: REQUIREMENTS_ID, method: "configRequirements/read" },
]
  .map((message) => `${JSON.stringify(message)}\n`)
  .join("");

export interface CodexSettings {
  /** The settings in effect once every layer is applied, managed ones too. */
  config: Record<string, unknown>;
  /** Features that a setting other than the ones in the arguments decides, as
   *  that setting names them; null when this Codex does not say. */
  decidedElsewhere: string[] | null;
}

export interface CodexCli {
  ask(...args: string[]): Promise<string>;
  settings(...args: string[]): Promise<CodexSettings>;
}

interface Answer {
  id?: unknown;
  method?: unknown;
  result?: {
    config?: unknown;
    /** Which layer each setting came from, by its dotted name. */
    origins?: Record<string, { name?: { type?: unknown } } | null> | null;
    /** What a company pins, or null. It wins over the config and does not show in it. */
    requirements?: { featureRequirements?: Record<string, unknown> | null } | null;
  } | null;
}

/** An answer, or null for anything else a later Codex may print. */
function answerIn(line: string): Answer | null {
  try {
    const message = JSON.parse(line) as Answer | null;
    return message && message.method === undefined ? message : null;
  } catch {
    return null;
  }
}

function decidedElsewhere(config: Answer, requirements: Answer | undefined): string[] | null {
  const origins = config.result?.origins;
  const pinned = requirements?.result?.requirements;
  if (!origins || pinned === undefined) return null;
  if (pinned !== null && pinned.featureRequirements === undefined) return null;
  const set = Object.entries(origins)
    .filter(([name, from]) => name.startsWith("features.") && from?.name?.type !== "sessionFlags")
    .map(([name]) => name.slice("features.".length));
  const pins = Object.entries(pinned?.featureRequirements ?? {});
  return [...set, ...pins.map(([name]) => name)];
}

function readSettings(answers: ReadonlyMap<unknown, Answer>): CodexSettings {
  const answer = answers.get(CONFIG_ID);
  const config = answer?.result?.config;
  if (!answer || !config || typeof config !== "object") throw new Error("no config in the answer");
  return {
    config: config as Record<string, unknown>,
    decidedElsewhere: decidedElsewhere(answer, answers.get(REQUIREMENTS_ID)),
  };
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
    settings: async (...args) => {
      const running = start([...args, "app-server"]);
      const { stdin, stdout } = running.child;
      const answers = new Map<unknown, Answer>();
      let pending = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      // It goes away when its input ends, answered or not.
      const enough = () => stdin?.end();
      stdout?.on("data", (chunk: Buffer | string) => {
        const lines = `${pending}${chunk}`.split("\n");
        pending = lines.pop() ?? "";
        for (const answer of lines.map(answerIn)) if (answer) answers.set(answer.id, answer);
        if (!answers.has(CONFIG_ID)) return;
        if (answers.has(REQUIREMENTS_ID)) enough();
        else timer ??= setTimeout(enough, REQUIREMENTS_WAIT_MS);
      });
      // One that exits at once is reported by `running`.
      stdin?.on("error", () => {});
      stdin?.write(CONFIG_REQUEST);
      try {
        await running;
      } finally {
        clearTimeout(timer);
      }
      return readSettings(answers);
    },
  };
}
