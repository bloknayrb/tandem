#!/usr/bin/env node
/**
 * A stand-in ACP agent for `acp-engine.test.ts` (ADR-060): it speaks the
 * shapes measured on OpenCode 1.19.6 and 2.6.6, or on codex-acp 2.17.0 with
 * `MOCK_ACP_DIALECT=codex`, and does what a script says.
 *
 * `MOCK_ACP_DIR` names a folder with:
 *   - `script.json`: `{ start?: {...}, turns: Step[][] }`. Each prompt, across
 *     restarts, takes the next turn; with none left a turn ends at once.
 *   - `log.jsonl`: what the agent saw, one JSON object a line.
 *
 * `start` (every run): `exit` (code, before answering), `stderr`, `agent`
 * (the profile it reports), `noBind`, `ignoreStop`, `silent` (never answers).
 * Steps: `{tool, args, status?}`; with `ask`, a permission request first, and
 * with `lateInput` the arguments only after that request (1.x); `{rename}`,
 * `{raw}` (an update as is), `{sleep}`, `{hang}` (until cancelled),
 * `{ignoreCancel}` (never ends), `{endAs}` (ends with that stop reason), `{askAfterCancel}`, `{exit}`, `{error}`,
 * `{request}` (any method), `{talkAfterCancel}` (an update after the cancel,
 * then never ends), `{later}` (a tool step once the turn has ended).
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const dir = process.env.MOCK_ACP_DIR;
const file = (name) => path.join(dir, name);
const log = (entry) => appendFileSync(file("log.jsonl"), `${JSON.stringify(entry)}\n`);
const script = () => JSON.parse(readFileSync(file("script.json"), "utf8"));
const start = script().start ?? {};
const codex = process.env.MOCK_ACP_DIALECT === "codex";
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}");

const sessionId = `mock-${process.pid}`;
let server;
let nextId = 1;
let onCancel;
const replies = new Map();

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const request = (method, params) =>
  new Promise((resolve) => {
    const id = `m${nextId++}`;
    replies.set(id, resolve);
    send({ id, method, params });
  });
const cancelled = () =>
  new Promise((resolve) => {
    onCancel = resolve;
  });

function takeTurn() {
  let used = 0;
  try {
    used = Number(readFileSync(file("used"), "utf8"));
  } catch {
    // The first turn.
  }
  writeFileSync(file("used"), String(used + 1));
  return script().turns?.[used] ?? [];
}

const OPTIONS = [
  { optionId: "once", name: "Allow once", kind: "allow_once" },
  { optionId: "always", name: "Always allow", kind: "allow_always" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];
const CODEX_OPTIONS = [
  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
  { optionId: "allow_session", name: "Allow for session", kind: "allow_always" },
  { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
  { optionId: "cancel", name: "Cancel", kind: "reject_once" },
];
/** What the log calls an answer, whichever agent this is. */
const ANSWERS = { allow_once: "once", allow_always: "always", reject_once: "reject" };

/** Codex says what a call is once, and its requests only name the call. */
async function useToolAsCodex(step) {
  const toolCallId = `call-${nextId++}`;
  const { name } = server;
  update({
    sessionUpdate: "tool_call",
    toolCallId,
    kind: "execute",
    status: "in_progress",
    ...(step.foreign
      ? { title: step.foreign, rawInput: { command: step.foreign } }
      : {
          title: `${name}: ${step.tool}`,
          rawInput: { server: name, tool: step.tool, arguments: step.args ?? {} },
          _meta: { is_mcp_tool_call: true },
        }),
  });
  // It asks about every tool of an MCP server, and about others when told to.
  if (step.tool || step.ask) {
    const { result } = await request("session/request_permission", {
      sessionId: step.session ?? sessionId,
      toolCall: { toolCallId, kind: "execute", status: "pending" },
      options: CODEX_OPTIONS,
      ...(step.tool ? { _meta: { is_mcp_tool_approval: true } } : {}),
    });
    const chosen = CODEX_OPTIONS.find((o) => o.optionId === result.outcome.optionId);
    if (step.ask) log({ answer: ANSWERS[chosen?.kind] ?? result.outcome.outcome });
    if (chosen?.kind !== "allow_once") {
      update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      return;
    }
  }
  update({ sessionUpdate: "tool_call_update", toolCallId, status: step.status ?? "completed" });
}

async function useTool(step) {
  if (codex) return useToolAsCodex(step);
  const toolCallId = `call-${nextId++}`;
  const title = step.foreign ?? `${server.name}_${step.tool}`;
  const args = step.args ?? {};
  update({ sessionUpdate: "tool_call", toolCallId, title, status: "pending", rawInput: {} });
  const run = { sessionUpdate: "tool_call_update", toolCallId, title, status: "in_progress" };
  if (!step.lateInput) update({ ...run, rawInput: args });
  if (step.ask) {
    const answer = request("session/request_permission", {
      sessionId: step.session ?? sessionId,
      toolCall: { toolCallId, title, ...(step.lateInput ? { rawInput: {} } : { rawInput: args }) },
      options: OPTIONS,
    });
    if (step.lateInput) setTimeout(() => update({ ...run, rawInput: args }), 30);
    const { result } = await answer;
    log({ answer: result.outcome.optionId ?? result.outcome.outcome });
    if (result.outcome.optionId !== "once") {
      update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      return;
    }
  }
  update({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: step.status ?? "completed",
    _meta: step._meta,
  });
}

async function play(step) {
  if (step.tool || step.foreign) await useTool(step);
  else if (step.raw) update(step.raw);
  else if (step.sleep) await new Promise((resolve) => setTimeout(resolve, step.sleep));
  else if (step.hang) await cancelled();
  else if (step.ignoreCancel) await new Promise(() => {});
  else if (step.later) setTimeout(() => void useTool(step.later), 100);
  else if (step.talkAfterCancel) {
    await cancelled();
    update(step.talkAfterCancel);
    await new Promise(() => {});
  } else if (step.askAfterCancel) {
    await cancelled();
    await useTool({ tool: "tandem_edit", args: { documentId: "d" }, ask: true });
  } else if (step.exit !== undefined) {
    process.stderr.write(`${step.stderr ?? "mock crash"}\n`);
    process.exit(step.exit);
  } else if (step.request) {
    const reply = await request(step.request, {});
    log({ reply: reply.error?.code ?? "ok" });
  }
}

async function onPrompt(id, params) {
  log({ prompt: params.prompt.map((b) => b.text).join("") });
  for (const step of takeTurn()) {
    if (step.error) {
      send({ id, error: { code: step.code ?? -32000, message: step.error, data: step.data } });
      return;
    }
    if (step.endAs) {
      send({ id, result: { stopReason: step.endAs } });
      return;
    }
    await play(step);
  }
  send({ id, result: { stopReason: "end_turn" } });
}

/** Connect back the way an MCP client does: `initialize` with the headers. */
async function bind() {
  const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]));
  await fetch(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
}

function onSessionNew(id, params) {
  [server] = params.mcpServers;
  if (start.refuse) {
    send({ id, error: start.refuse });
    return;
  }
  log({ cwd: params.cwd, server: { ...server, headers: server.headers.map((h) => h.name) } });
  if (!start.noBind) void bind();
  const currentValue = start.agent ?? (codex ? process.env.MOCK_ACP_MODE : config.default_agent);
  send({ id, result: { sessionId, configOptions: [{ id: "mode", currentValue }] } });
}

const handlers = {
  initialize: (id) =>
    !start.silent &&
    send({
      id,
      result: { protocolVersion: 1, agentInfo: { name: "mock", version: "2.6.6" } },
    }),
  "session/new": onSessionNew,
  "session/prompt": (id, params) => void onPrompt(id, params),
  "session/cancel": () => {
    log({ cancel: true });
    onCancel?.();
  },
};

log({ start: process.pid });
if (start.stderr) process.stderr.write(`${start.stderr}\n`);
if (start.exit !== undefined) process.exit(start.exit);
if (start.ignoreStop) process.on("SIGTERM", () => {});

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method) handlers[message.method]?.(message.id, message.params);
  else {
    replies.get(message.id)?.(message);
    replies.delete(message.id);
  }
});
lines.on("close", () => {
  if (!start.ignoreStop) process.exit(0);
  setInterval(() => {}, 1_000);
});
