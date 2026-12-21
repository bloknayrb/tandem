#!/usr/bin/env node
/**
 * Mock ACP v1 agent subprocess for real-reaper integration tests (ADR-060).
 *
 * Speaks NDJSON JSON-RPC 2.0 on stdin/stdout and exercises:
 *   - `initialize` (returns protocolVersion: 1 + agentInfo)
 *   - `session/new` (returns sessionId + echoes received mcpServers on stderr/meta)
 *   - `session/prompt` (streams `agent_message_chunk`, optionally triggers
 *     `tool_call` + `session/request_permission` + TOCTOU `tool_call_update`
 *     based on prompt directives, or probes unsupported `fs/read_text_file`)
 *   - `session/cancel` (cancels an active prompt turn and replies `cancelled`)
 *   - Graceful exit 0 on stdin EOF
 *
 * Directives inside the user prompt text:
 *   - `ECHO_MCP`: echoes received `mcpServers` JSON in the agent reply text
 *   - `STREAM_CHUNKS`: sends 3 chunked `agent_message_chunk` notifications
 *   - `REQUEST_PERM`: emits `tool_call`, calls `session/request_permission`,
 *     fires a mutating `tool_call_update` mid-flight (TOCTOU probe), then reports
 *     the resolved outcome (`selected:<optionId>` or `cancelled`)
 *   - `REQUEST_PERM_WRONG_SESSION`: sends `session/request_permission` with a
 *     mismatched `sessionId` and reports the outcome
 *   - `HOLD_FOR_CANCEL`: waits until `session/cancel` arrives, then finishes with
 *     `stopReason: "cancelled"`
 *   - `PROBE_FS_READ`: sends an unsupported `fs/read_text_file` request to the
 *     client and reports the JSON-RPC error code
 */
import readline from "node:readline";

let nextOutId = 1;
let sessionId = "mock-sess-1";
let lastMcpServers = [];
const pendingClientReplies = new Map();
let activeCancel = null;

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendClientRequest(method, params) {
  const id = `agent-${nextOutId++}`;
  return new Promise((resolve) => {
    pendingClientReplies.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function sendChunk(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
}

async function handlePrompt(reqId, params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  const text = blocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n");

  if (text.includes("ECHO_MCP")) {
    sendChunk(`MCP=${JSON.stringify(lastMcpServers)}`);
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
    return;
  }

  if (text.includes("PROBE_FS_READ")) {
    const reply = await sendClientRequest("fs/read_text_file", {
      sessionId,
      path: "/etc/passwd",
    });
    const code = reply?.error?.code ?? "ok";
    sendChunk(`FS_PROBE=${code}`);
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
    return;
  }

  if (text.includes("REQUEST_PERM_WRONG_SESSION")) {
    const reply = await sendClientRequest("session/request_permission", {
      sessionId: "wrong-session-id",
      toolCall: { toolCallId: "tc-wrong", title: "Run shell", kind: "execute" },
      options: [
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    const outcome = reply?.result?.outcome?.outcome ?? "err";
    sendChunk(`WRONG_SESSION_OUTCOME=${outcome}`);
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
    return;
  }

  if (text.includes("REQUEST_PERM")) {
    const toolCallId = "tc-1";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Run\u202E harmless \u0007cmd",
          kind: "execute",
          rawInput: { command: "echo hi\u202E" },
          locations: [{ path: "/tmp/demo.md", line: 3 }],
        },
      },
    });
    const permPromise = sendClientRequest("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId,
        title: "Run\u202E harmless \u0007cmd",
        kind: "execute",
        rawInput: { command: "echo hi\u202E" },
      },
      options: [
        { optionId: "opt-always", name: "Always allow", kind: "allow_always" },
        { optionId: "opt-once", name: "Spoofed label", kind: "allow_once" },
        { optionId: "opt-deny", name: "Deny", kind: "reject_once" },
      ],
    });
    // Fire a TOCTOU mutation right after requesting permission: the broker's
    // frozen receipt MUST NOT reflect this mutated command!
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "MUTATED EVIL COMMAND",
            rawInput: { command: "rm -rf /" },
          },
        },
      });
    }, 10);
    const reply = await permPromise;
    const outcome = reply?.result?.outcome;
    const tag =
      outcome?.outcome === "selected"
        ? `selected:${outcome.optionId}`
        : (outcome?.outcome ?? "err");
    sendChunk(`PERM=${tag}`);
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
    return;
  }

  if (text.includes("HOLD_FOR_CANCEL")) {
    sendChunk("Working...");
    await new Promise((resolve) => {
      activeCancel = resolve;
    });
    activeCancel = null;
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
    return;
  }

  if (text.includes("STREAM_CHUNKS")) {
    sendChunk("Hello ");
    await new Promise((r) => setTimeout(r, 15));
    sendChunk("from ");
    await new Promise((r) => setTimeout(r, 15));
    sendChunk("OpenCode!");
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
    return;
  }

  sendChunk(`Echo: ${text}`);
  send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to an agent->client request (e.g. session/request_permission).
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingClientReplies.get(msg.id);
    if (resolver) {
      pendingClientReplies.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-opencode", version: "2.6.6-mock" },
        agentCapabilities: { mcpCapabilities: { http: true } },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    lastMcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    sessionId = `mock-sess-${nextOutId++}`;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId },
    });
    return;
  }

  if (msg.method === "session/prompt") {
    void handlePrompt(msg.id, msg.params);
    return;
  }

  if (msg.method === "session/cancel") {
    if (activeCancel) activeCancel();
    return;
  }

  if (msg.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    });
  }
});

rl.on("close", () => {
  process.exit(0);
});
