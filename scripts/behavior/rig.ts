/**
 * One trial of a behaviour case: a throwaway Tandem, a throwaway home folder, and one Claude Code
 * session, started the way Tandem's desktop app starts it ("tandem") or the way a person does in a
 * terminal ("hand"). See README.md beside this file.
 *
 * It uses Tandem's normal ports and not the reserved ones in scripts/test-ports.ts, because it tests
 * an installed Tandem as a user has it, and the editor in that is built for those ports. So it runs
 * only in the container in this folder, where the user's own Tandem cannot be; `assertContainer`
 * refuses anywhere else.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type Browser, chromium, type Page } from "@playwright/test";
import WebSocket from "ws";
import * as Y from "yjs";
import { extractText, getElementText } from "../../src/server/mcp/document-model.js";
import {
  CTRL_ROOM,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
  Y_MAP_CHAT,
} from "../../src/shared/constants.js";
import { INTEGRATIONS_SCHEMA_VERSION } from "../../src/shared/integrations/contract.js";
import { CLAUDE_STREAM_JSON_FLAGS } from "../../src/shared/launcher/claude-flags.js";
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
  /** Files to put in Tandem's app data, by name. */
  appData: Record<string, unknown>;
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
  tool_use_id?: string;
  is_error?: boolean;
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
  permission_denials?: { tool_name?: string; tool_use_id?: string }[];
  modelUsage?: Record<string, unknown>;
  message?: { id?: string; content?: StreamBlock[] | string; model?: string };
}
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}
export interface ToolUse extends ToolCall {
  id: string;
  /** Where in the stream it stands. */
  line: number;
  /** Calls made side by side share one. */
  messageId: string;
}

/** What a trial left behind. */
export interface Observed {
  text: Record<string, string>;
  /** Each top-level block of a document. */
  blocks: Record<string, { type: string; text: string }[]>;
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

export const blocksOf = (l: StreamLine): StreamBlock[] =>
  Array.isArray(l.message?.content) ? l.message.content : [];

export function toolUses(lines: StreamLine[]): ToolUse[] {
  return lines.flatMap((l, line) =>
    l.type !== "assistant"
      ? []
      : blocksOf(l)
          .filter((b) => b.type === "tool_use")
          .map((b) => ({
            name: b.name ?? "",
            input: b.input ?? {},
            id: b.id ?? "",
            line,
            messageId: l.message?.id ?? String(line),
          })),
  );
}

export const toolCalls = (lines: StreamLine[]): ToolCall[] =>
  toolUses(lines).map(({ name, input }) => ({ name, input }));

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

/** Docker puts this file in every container. */
function assertContainer(): void {
  if (!fs.existsSync("/.dockerenv")) {
    throw new Error(
      "Run it in its container (see README.md): here it could drive your own Tandem.",
    );
  }
}

async function assertPortsFree(): Promise<void> {
  for (const { port } of [new URL(HTTP), new URL(WS)]) {
    const taken = await new Promise<boolean>((done) => {
      const socket = net.connect(Number(port), "127.0.0.1");
      socket.once("connect", () => done(true)).once("error", () => done(false));
      socket.once("connect", () => socket.destroy());
    });
    if (taken) throw new Error(`127.0.0.1:${port} is in use.`);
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
  private other: Client | undefined;
  /** Claude has finished its turn, or the trial is over. */
  private idle = true;
  /** The rig stopped Tandem. */
  tandemGone = false;
  /** Why the session started by hand could not run, or take a line. */
  private handError: string | null = null;
  steppedIn: number | undefined;
  /** How much of the stream was there when the user last acted. */
  actedAt = 0;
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
    assertContainer();
    this.seedTandem();
    this.seedClaude();
  }

  doc(name: string): string {
    return path.join(this.docsDir, name);
  }

  private env(): NodeJS.ProcessEnv {
    const keep = ["PATH", "LANG", "HTTPS_PROXY", "HTTP_PROXY", "NODE_EXTRA_CA_CERTS"];
    keep.push("CLAUDE_CODE_OAUTH_TOKEN", "TANDEM_REAPER_PATH");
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
      schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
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
    for (const [name, value] of Object.entries(this.opts.appData)) write(name, value);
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

  /**
   * Whether the end of the skill stands in Claude Code's own record of the conversation. The stream
   * doesn't tell: a typed `/tandem` puts the skill in without a tool call.
   */
  hadSkill(): boolean {
    if (this.opts.skill === null) return false;
    const end = fs.readFileSync(this.opts.skill, "utf8").trimEnd().split("\n").at(-1) ?? "";
    const records = path.join(this.home, ".claude/projects");
    if (!fs.existsSync(records)) return false;
    return fs
      .readdirSync(records, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
      .some((f) =>
        fs
          .readFileSync(path.join(f.parentPath, f.name), "utf8")
          .includes(JSON.stringify(end).slice(1, -1)),
      );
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
    await context.addInitScript(() => {
      try {
        localStorage.setItem("tandem:modelPickerDismissed", "1");
      } catch {
        // A sandboxed frame in the page has no storage, and shows no picker.
      }
    });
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
    const err = fs.openSync(path.join(this.opts.dir, "claude.log"), "a");
    const out = fs.openSync(this.streamFile, "a");
    this.hand = spawn(this.opts.claude, CLAUDE_STREAM_JSON_FLAGS, {
      cwd: this.docsDir,
      env: this.env(),
      stdio: ["pipe", out, err],
    });
    // Unheard, either of these would end the whole run and not only this trial.
    this.hand.on("error", (e) => (this.handError = e.message));
    this.hand.stdin?.on("error", (e) => (this.handError = e.message));
    fs.closeSync(out);
    fs.closeSync(err);
  }

  /** Type a line in Claude's terminal. */
  say(text: string): void {
    const turn = { type: "user", message: { role: "user", content: [{ type: "text", text }] } };
    this.hand?.stdin?.write(`${JSON.stringify(turn)}\n`);
  }

  /** Mark this point in the stream: from here on, Claude faces what the rig just did. */
  stepIn(): void {
    this.steppedIn = this.stream().length;
  }

  /** Wait until Claude has the answer of one of these tools, called since the user last acted. */
  async toolAnswered(names: string[]): Promise<boolean> {
    const from = this.actedAt;
    for (;;) {
      const lines = this.stream();
      const asked = new Set(
        toolUses(lines)
          .filter((u) => u.line >= from && names.includes(shortName(u.name)))
          .map((u) => u.id),
      );
      const answered = lines
        .slice(from)
        .some(
          (l) =>
            l.type === "user" && blocksOf(l).some((b) => b.tool_use_id && asked.has(b.tool_use_id)),
        );
      if (answered) return true;
      if (this.idle) return false;
      await sleep(40);
    }
  }

  async untilText(name: string, text: string): Promise<void> {
    await until(
      async () => (await this.observe()).text[name]?.includes(text),
      10_000,
      () => new NoResult(`What the user typed never reached ${name}`),
    );
  }

  changeOnDisk(name: string, text: string): void {
    fs.writeFileSync(this.doc(name), text);
  }

  async killTandem(): Promise<void> {
    const server = this.server;
    if (!server) return;
    // `exit` never comes again for one that already crashed.
    if (server.exitCode === null && server.signalCode === null) {
      const gone = new Promise((r) => server.once("exit", r));
      server.kill("SIGKILL");
      await gone;
    }
    this.tandemGone = true;
  }

  /** A second Claude Code session, through the same bridge, that opens a document for itself. */
  async otherClaudeOpens(name: string): Promise<void> {
    const config = JSON.parse(fs.readFileSync(path.join(this.home, ".claude.json"), "utf8"));
    const entry = config.mcpServers.tandem as {
      command?: string;
      args: string[];
      env?: Record<string, string>;
    };
    if (!entry.command) throw new NoResult("Setup gave Claude Code no bridge to Tandem");
    this.other = new Client({ name: "claude-code", version: "2.0.0" });
    await this.other.connect(
      new StdioClientTransport({
        command: entry.command,
        args: entry.args,
        env: {
          ...(this.env() as Record<string, string>),
          ...entry.env,
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000018",
        },
        stderr: "ignore",
      }),
    );
    const opened = await this.other.callTool({
      name: "tandem_open",
      arguments: { filePath: this.doc(name) },
    });
    if (opened.isError) throw new NoResult(`The other session could not open ${name}`);
  }

  /**
   * Wait until a turn has ended since `before` results, and nothing has come for a while. "Not
   * busy" alone would pass before the wake is written, and between two turns.
   */
  async waitForFinish(before: number): Promise<void> {
    this.idle = false;
    try {
      await this.finished(before);
    } finally {
      this.idle = true;
    }
  }

  private async finished(before: number): Promise<void> {
    let seen = -1;
    let since = Date.now();
    const done = async () => {
      const stream = this.stream();
      if (stream.length !== seen) {
        seen = stream.length;
        since = Date.now();
        return false;
      }
      if (Date.now() - since < QUIET_MS) return false;
      const last = stream.filter((l) => l.type === "assistant" || l.type === "result").at(-1);
      if (this.results() <= before || last?.type !== "result") {
        const { exitCode = null, signalCode = null } = this.hand ?? {};
        const gone = this.handError ?? exitCode ?? signalCode;
        if (gone !== null) throw new NoResult(`Claude Code stopped by itself: ${gone}`);
        if (this.opts.startedBy === "tandem" && seen > 0 && !(await this.launched()).running)
          throw new NoResult("Claude Code stopped by itself; see server.log");
        return false;
      }
      if (last.is_error) throw new NoResult(`Claude Code reported an error: ${last.result ?? ""}`);
      return this.opts.startedBy === "hand" || !(await this.launched()).busy;
    };
    await until(done, this.opts.turnLimitMs, () => {
      // Since the user last acted: an earlier turn says nothing about whether this one began.
      const ran = this.stream()
        .slice(this.actedAt)
        .some((l) => l.type === "assistant");
      return ran
        ? new Stalled("Claude did not finish in time")
        : new NoResult("Claude never took a turn; see server.log or claude.log");
    });
  }

  /** The session Tandem started, as Tandem sees it. */
  private async launched(): Promise<{ running: boolean; busy: boolean }> {
    const body = (await fetch(`${HTTP}/api/launcher/status`).then((r) => r.json())) as {
      running?: boolean;
      busy?: boolean;
      data?: { running?: boolean; busy?: boolean };
    };
    const s = body.data ?? body;
    return { running: s.running === true, busy: s.busy === true };
  }

  private async room<T>(name: string, token: string, read: (doc: Y.Doc) => T): Promise<T> {
    const doc = new Y.Doc();
    const socket = new HocuspocusProviderWebsocket({
      url: WS,
      WebSocketPolyfill: LocalWebSocket,
    });
    let provider: HocuspocusProvider | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new NoResult(`No sync for ${name}`)), 15_000);
        provider = new HocuspocusProvider({
          websocketProvider: socket,
          name,
          document: doc,
          token,
          onSynced: () => resolve(),
          onAuthenticationFailed: ({ reason }) => reject(new NoResult(`Refused: ${reason}`)),
        });
        provider.attach();
      });
      return read(doc);
    } finally {
      clearTimeout(timer);
      provider?.destroy();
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
    const seen: Observed = { text: {}, blocks: {}, annotations: {}, replies: {}, chat: [] };
    for (const [name, id] of Object.entries(this.docIds)) {
      await this.room(id, token, (doc) => {
        seen.text[name] = extractText(doc);
        seen.blocks[name] = doc
          .getXmlFragment("default")
          .toArray()
          .filter((b) => b instanceof Y.XmlElement)
          .map((b) => ({ type: b.nodeName, text: getElementText(b) }));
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
    await this.other?.close().catch(() => {});
    for (const child of [this.hand, this.server]) {
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await Promise.race([gone, sleep(8_000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      // The next trial needs its ports.
      await gone;
    }
  }
}
