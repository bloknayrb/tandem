/**
 * One trial of a behaviour case: a throwaway Tandem, a throwaway home folder, and one Claude Code
 * session, started the way Tandem's desktop app starts it ("tandem") or the way a person does in a
 * terminal ("hand"). See README.md beside this file.
 *
 * It uses Tandem's normal ports, so it must run where no other Tandem does: the container in this
 * folder, or a machine without one. `assertPortsFree` refuses otherwise.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { type Browser, chromium, type Page } from "@playwright/test";
import WebSocket from "ws";
import * as Y from "yjs";
import { extractText } from "../../src/server/mcp/document-model.js";
import {
  CTRL_ROOM,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
  Y_MAP_CHAT,
} from "../../src/shared/constants.js";
import { TANDEM_MCP_ALLOW_RULES } from "../../src/shared/launcher/claude-flags.js";
import { isLivenessOnlyEnvelope } from "../../src/shared/launcher/stream-envelope.js";
import type { Annotation, AnnotationReply, ChatMessage } from "../../src/shared/types.js";

export const REPO = path.resolve(import.meta.dirname, "../..");
/**
 * An installed Tandem (`npm install -g` of a packed build), never the checkout: setup gives a
 * checkout a different Claude Code entry from the one users get.
 */
const TANDEM = process.env.RIG_TANDEM ?? "/opt/tandem/lib/node_modules/tandem-editor";
const HTTP = "http://127.0.0.1:3479";
const WS = "ws://127.0.0.1:3478";
/** How long with nothing new before a finished turn counts as the end of the work. */
const QUIET_MS = 6_000;

export type StartedBy = "tandem" | "hand";

/** The run could not be judged. Never counts for or against Claude. */
export class NoResult extends Error {
  override readonly name = "NoResult";
}
/** Claude started and never finished. Counts against it. */
export class Stalled extends Error {
  override readonly name = "Stalled";
}

export interface TrialOptions {
  dir: string;
  startedBy: StartedBy;
  /** The `claude` program: the real one, or scripted-claude.mjs. */
  claude: string;
  model: string | undefined;
  /** SKILL.md to install, or null for none. */
  skill: string | null;
  docs: Record<string, string>;
  /** Extra variables, for scripted-claude.mjs. */
  env?: Record<string, string>;
  turnLimitMs: number;
}

interface StreamBlock {
  type: string;
  name?: string;
  id?: string;
  input?: Record<string, unknown>;
  text?: string;
}
export interface StreamLine {
  type: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  tools?: string[];
  model?: string;
  total_cost_usd?: number;
  num_turns?: number;
  permission_denials?: { tool_name?: string }[];
  modelUsage?: Record<string, unknown>;
  message?: { content?: StreamBlock[] | string; model?: string };
}
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

/** What a trial left behind. */
export interface Observed {
  text: Record<string, string>;
  annotations: Record<string, Annotation[]>;
  replies: Record<string, AnnotationReply[]>;
  chat: ChatMessage[];
}

/** Every line that says something: `keep_alive` lines come while Claude is idle too. */
export function parseStream(raw: string): StreamLine[] {
  const out: StreamLine[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as StreamLine;
      if (!isLivenessOnlyEnvelope(parsed)) out.push(parsed);
    } catch {
      // A line cut by a kill; the ones before it still stand.
    }
  }
  return out;
}

export function toolCalls(lines: StreamLine[]): ToolCall[] {
  return lines.flatMap((l) => {
    const content = l.type === "assistant" ? l.message?.content : undefined;
    if (!Array.isArray(content)) return [];
    return content
      .filter((b) => b.type === "tool_use")
      .map((b) => ({ name: b.name ?? "", input: b.input ?? {} }));
  });
}

/** `mcp__tandem__tandem_edit` and the plugin's spelling both read `tandem_edit`. */
export const shortName = (name: string): string => name.replace(/^mcp__.*__/, "");

const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;

export const withoutToken = (text: string): string =>
  token ? text.replaceAll(token, "[token removed]") : text;

/** Blank the sign-in token out of anything a trial recorded. True if it was there. */
export function redactToken(dir: string): boolean {
  if (!token) return false;
  let found = false;
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(f.parentPath, f.name);
    if (!f.isFile() || !fs.readFileSync(file).includes(token)) continue;
    fs.writeFileSync(file, withoutToken(fs.readFileSync(file, "utf8")));
    found = true;
  }
  return found;
}

export async function assertPortsFree(): Promise<void> {
  const answered = await fetch(`${HTTP}/health`).then(
    () => true,
    () => false,
  );
  if (answered) {
    throw new Error("Something already answers on 127.0.0.1:3479. Close Tandem, or use Docker.");
  }
}

async function until<T>(
  probe: () => T | Promise<T>,
  ms: number,
  onTimeout: () => Error,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw onTimeout();
    await sleep(250);
  }
}

/** Hocuspocus refuses a connection with no Origin, and Node's client sends none. */
class LocalWebSocket extends WebSocket {
  constructor(url: string, protocols?: string | string[]) {
    super(url, protocols, { origin: HTTP });
  }
}

export class Trial {
  readonly docsDir: string;
  private readonly home: string;
  private readonly data: string;
  private readonly streamFile: string;
  private server: ChildProcess | undefined;
  private hand: ChildProcess | undefined;
  private browser: Browser | undefined;
  private docIds: Record<string, string> = {};
  page!: Page;

  constructor(readonly opts: TrialOptions) {
    this.docsDir = path.join(opts.dir, "docs");
    this.home = path.join(opts.dir, "home");
    this.data = path.join(opts.dir, "data");
    this.streamFile = path.join(opts.dir, "stream.jsonl");
    for (const d of [this.docsDir, this.home, this.data, path.join(this.home, ".claude")]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(this.streamFile, "");
    for (const [name, text] of Object.entries(opts.docs)) fs.writeFileSync(this.doc(name), text);
  }

  /** Set up Tandem and Claude Code in the trial's home. */
  prepare(): void {
    this.seedTandem();
    this.seedClaude();
  }

  doc(name: string): string {
    return path.join(this.docsDir, name);
  }

  private env(): NodeJS.ProcessEnv {
    const keep = ["PATH", "LANG", "HTTPS_PROXY", "HTTP_PROXY", "NODE_EXTRA_CA_CERTS"];
    keep.push(
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "TANDEM_REAPER_PATH",
    );
    const env: NodeJS.ProcessEnv = {};
    for (const k of keep) if (process.env[k]) env[k] = process.env[k];
    return {
      ...env,
      ...this.opts.env,
      HOME: this.home,
      NO_PROXY: "127.0.0.1,localhost",
      DISABLE_AUTOUPDATER: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      TANDEM_APP_DATA_DIR: this.data,
      TANDEM_NO_SAMPLE: "1",
      TANDEM_DISABLE_FIRST_RUN_WIZARD: "1",
      ...(this.opts.model ? { ANTHROPIC_MODEL: this.opts.model } : {}),
    };
  }

  /** Past first launch: Claude Code is set up, and the one-time hello has been said. */
  private seedTandem(): void {
    const write = (name: string, value: unknown) =>
      fs.writeFileSync(path.join(this.data, name), JSON.stringify(value), { mode: 0o600 });
    const { version } = JSON.parse(fs.readFileSync(path.join(TANDEM, "package.json"), "utf8"));
    write("first-run-greeting.json", { version: 1, state: "done", greetedOn: version });
    write("integrations.json", {
      schemaVersion: 5,
      integrations: [
        {
          kind: "claude-code",
          id: "claude-code",
          label: "Claude Code",
          configPath: path.join(this.home, ".claude.json"),
          transport: "http",
          url: `${HTTP}/mcp`,
          apply: "create",
        },
      ],
    });
  }

  /** What `tandem setup` writes, then the skill under test in place of the shipped one. */
  private seedClaude(): void {
    fs.writeFileSync(
      path.join(this.home, ".claude.json"),
      JSON.stringify({ hasCompletedOnboarding: true }),
    );
    execFileSync(
      process.execPath,
      [
        path.join(TANDEM, "dist/cli/index.js"),
        "setup",
        "--apply",
        "--force",
        "--target=claude-code",
      ],
      { env: this.env(), stdio: "pipe" },
    );
    const dir = path.join(this.home, ".claude/skills/tandem");
    fs.rmSync(dir, { recursive: true, force: true });
    if (this.opts.skill === null) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(this.opts.skill, path.join(dir, "SKILL.md"));
  }

  /** Whether the skill under test is still the one installed: a server start can replace it. */
  skillUnchanged(): boolean {
    const file = path.join(this.home, ".claude/skills/tandem/SKILL.md");
    if (this.opts.skill === null) return !fs.existsSync(file);
    return fs.existsSync(file) && fs.readFileSync(file).equals(fs.readFileSync(this.opts.skill));
  }

  /** Start Tandem, open the documents as the user (the last one is in front), and the editor. */
  async startTandem(): Promise<void> {
    await assertPortsFree();
    const tee = path.join(this.opts.dir, "claude-tee");
    fs.writeFileSync(
      tee,
      `#!/bin/bash\ncase " $* " in\n  *" stream-json "*) exec "${this.opts.claude}" "$@" > >(exec tee -a "${this.streamFile}") ;;\n  *) exec "${this.opts.claude}" "$@" ;;\nesac\n`,
      { mode: 0o755 },
    );
    const log = fs.openSync(path.join(this.opts.dir, "server.log"), "a");
    this.server = spawn(process.execPath, [path.join(TANDEM, "dist/server/index.js")], {
      cwd: this.home,
      env: {
        ...this.env(),
        TANDEM_CLAUDE_CMD: tee,
        ...(this.opts.startedBy === "hand" ? { TANDEM_DISABLE_LAUNCHER: "1" } : {}),
      },
      stdio: ["ignore", log, log],
    });
    fs.closeSync(log);
    await until(
      () =>
        fetch(`${HTTP}/health`).then(
          (r) => r.ok,
          () => false,
        ),
      30_000,
      () => new NoResult("Tandem did not start; see server.log"),
    );
    for (const name of Object.keys(this.opts.docs)) {
      const r = await fetch(`${HTTP}/api/open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filePath: this.doc(name) }),
      });
      const body = (await r.json()) as { data?: { documentId?: string }; documentId?: string };
      const id = body.data?.documentId ?? body.documentId;
      if (!r.ok || !id) throw new NoResult(`Could not open ${name}: ${JSON.stringify(body)}`);
      this.docIds[name] = id;
    }
    this.browser = await chromium.launch({ executablePath: process.env.RIG_CHROMIUM || undefined });
    const context = await this.browser.newContext({ viewport: { width: 1500, height: 950 } });
    await context.addInitScript(() => localStorage.setItem("tandem:modelPickerDismissed", "1"));
    this.page = await context.newPage();
    await this.page.goto(HTTP);
    await this.page.locator(".tiptap p").first().waitFor({ timeout: 20_000 });
  }

  stream(): StreamLine[] {
    return parseStream(fs.readFileSync(this.streamFile, "utf8"));
  }

  results(): number {
    return this.stream().filter((l) => l.type === "result").length;
  }

  /** Start Claude Code as in a terminal, with the permissions Tandem's own session has. */
  startHand(): void {
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json"];
    args.push("--verbose", "--permission-mode", "auto", "--allowedTools");
    args.push(TANDEM_MCP_ALLOW_RULES.join(","));
    const err = fs.openSync(path.join(this.opts.dir, "claude.log"), "a");
    const out = fs.openSync(this.streamFile, "a");
    this.hand = spawn(this.opts.claude, args, {
      cwd: this.docsDir,
      env: this.env(),
      stdio: ["pipe", out, err],
    });
    fs.closeSync(out);
    fs.closeSync(err);
  }

  /** Type a line in Claude's terminal. */
  say(text: string): void {
    const turn = { type: "user", message: { role: "user", content: [{ type: "text", text }] } };
    this.hand?.stdin?.write(`${JSON.stringify(turn)}\n`);
  }

  /**
   * Wait until a turn has ended since `before` results, and nothing has come for a while. "Not
   * busy" alone would pass before the wake is written, and between two turns.
   */
  async waitForFinish(before: number): Promise<void> {
    let seen = -1;
    let since = Date.now();
    const done = async () => {
      const stream = this.stream();
      if (stream.length !== seen) {
        seen = stream.length;
        since = Date.now();
        return false;
      }
      if (Date.now() - since < QUIET_MS || this.results() <= before) return false;
      const last = stream.filter((l) => l.type === "assistant" || l.type === "result").at(-1);
      if (last?.type !== "result") return false;
      if (last.is_error) throw new NoResult(`Claude Code reported an error: ${last.result ?? ""}`);
      return this.opts.startedBy === "hand" || !(await this.launchedBusy());
    };
    await until(done, this.opts.turnLimitMs, () => {
      const ran = this.stream().some((l) => l.type === "assistant");
      return ran
        ? new Stalled("Claude did not finish in time")
        : new NoResult("Claude never took a turn; see server.log or claude.log");
    });
  }

  private async launchedBusy(): Promise<boolean> {
    const s = (await fetch(`${HTTP}/api/launcher/status`).then((r) => r.json())) as {
      running?: boolean;
      busy?: boolean;
      data?: { running?: boolean; busy?: boolean };
    };
    return (s.data ?? s).busy === true;
  }

  private async room<T>(name: string, token: string, read: (doc: Y.Doc) => T): Promise<T> {
    const doc = new Y.Doc();
    const socket = new HocuspocusProviderWebsocket({
      url: WS,
      WebSocketPolyfill: LocalWebSocket,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new NoResult(`No sync for ${name}`)), 15_000);
        const provider = new HocuspocusProvider({
          websocketProvider: socket,
          name,
          document: doc,
          token,
          onSynced: () => {
            clearTimeout(timer);
            resolve();
          },
          onAuthenticationFailed: ({ reason }) => reject(new NoResult(`Refused: ${reason}`)),
        });
        provider.attach();
      });
      return read(doc);
    } finally {
      socket.destroy();
      doc.destroy();
    }
  }

  /** Read the live state as an editor window would: no MCP session, so nothing is claimed. */
  async observe(): Promise<Observed> {
    const health = (await fetch(`${HTTP}/api/info`).then((r) => r.json())) as {
      generationId?: string;
      data?: { generationId?: string };
    };
    const token = health.generationId ?? health.data?.generationId ?? "";
    // A record's identity is its key in the map, whatever `id` it carries.
    const values = <T>(doc: Y.Doc, map: string) =>
      [...doc.getMap(map).entries()].map(([id, v]) => ({ ...(v as T), id }));
    const seen: Observed = { text: {}, annotations: {}, replies: {}, chat: [] };
    for (const [name, id] of Object.entries(this.docIds)) {
      await this.room(id, token, (doc) => {
        seen.text[name] = extractText(doc);
        seen.annotations[name] = values<Annotation>(doc, Y_MAP_ANNOTATIONS);
        seen.replies[name] = values<AnnotationReply>(doc, Y_MAP_ANNOTATION_REPLIES);
      });
    }
    seen.chat = await this.room(CTRL_ROOM, token, (doc) => values<ChatMessage>(doc, Y_MAP_CHAT));
    seen.chat.sort((a, b) => a.timestamp - b.timestamp);
    return seen;
  }

  async stop(): Promise<void> {
    await this.browser?.close().catch(() => {});
    for (const child of [this.hand, this.server]) {
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await Promise.race([gone, sleep(8_000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }
}
