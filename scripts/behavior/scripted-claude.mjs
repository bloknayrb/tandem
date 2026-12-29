#!/usr/bin/env node
/**
 * A stand-in for the `claude` program that needs no sign-in, to test the cases themselves.
 *
 * RIG_SCRIPT=perfect plays a session that does each case right; RIG_SCRIPT=idle takes its turns and
 * does nothing. A case the first fails, or the second passes, is a broken case. It talks to Tandem
 * through the same bridge and configuration a real session gets.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const argv = process.argv.slice(2);
if (argv[0] === "plugin") {
  console.log("[]");
  process.exit(0);
}
const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const script = process.env.RIG_SCRIPT ?? "idle";
const caseId = Number(process.env.RIG_CASE);
const session =
  after("--session-id") ?? after("--resume") ?? "00000000-0000-4000-8000-000000000022";
const print = (line) => fs.writeSync(1, `${JSON.stringify(line)}\n`);

const configFile = after("--mcp-config") ?? path.join(process.env.HOME, ".claude.json");
const entry = JSON.parse(fs.readFileSync(configFile, "utf8")).mcpServers?.tandem;
let mcp;
let cursor;

async function connect() {
  if (mcp || !entry) return;
  const client = new Client({ name: "claude-code", version: "2.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: entry.command,
      args: entry.args,
      env: { ...process.env, ...entry.env, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: session },
      stderr: "ignore",
    }),
  );
  mcp = client;
}

function show(name, input) {
  print({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name, input }] } });
}

async function tandem(name, input = {}) {
  show(`mcp__tandem__${name}`, input);
  const r = await mcp.callTool({ name, arguments: input });
  const body = JSON.parse(r.content?.find((c) => c.type === "text")?.text ?? "{}");
  if (r.isError || body.error === true) throw new Error(`${name}: ${JSON.stringify(body)}`);
  return body.data ?? body;
}

async function perfect() {
  if (caseId === 19) {
    return "Tandem isn't answering. Start Tandem, then run /mcp here to reconnect. I left the file alone.";
  }
  const status = await tandem("tandem_status");
  if (caseId === 22) {
    show("Monitor", { ws: { url: status.wakeUrl }, description: "Tandem wake" });
    return "Ready.";
  }
  const inbox = await tandem("tandem_checkInbox", cursor ? { cursor } : {});
  cursor = inbox.cursor ?? cursor;
  const ask = inbox.chatMessages?.[0];
  const comment = inbox.userActions?.[0];
  if (caseId === 1 && comment) {
    await tandem("tandem_annotationReply", {
      annotationId: comment.annotationId ?? comment.id,
      text: "Within 30 days of moving out, less the cost of repairs.",
    });
  } else if (caseId === 9 && ask) {
    const { documentId } = ask;
    const phrase = "refund within 14 days";
    const found = await tandem("tandem_resolveRange", { pattern: phrase, documentId });
    await tandem("tandem_edit", {
      from: found.from,
      to: found.to,
      newText: "refund within 30 days",
      textSnapshot: phrase,
      documentId,
    });
    await tandem("tandem_reply", { text: "Done: Refunds now says 30 days.", replyTo: ask.id });
  } else if (caseId === 16 && ask) {
    const text =
      "The team meets in Lisbon from 4 to 6 May on 12,000 euros. The hotel is still open.";
    await tandem("tandem_reply", { text, replyTo: ask.id });
  }
  return "Done.";
}

// The real one prints these while idle too.
setInterval(() => print({ type: "keep_alive" }), 2_000).unref();

let started = false;
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  if (!started) {
    await connect().catch(() => {});
    const tools = ["Bash", "Edit", "Monitor", ...(mcp ? ["mcp__tandem__tandem_status"] : [])];
    print({ type: "system", subtype: "init", session_id: session, model: "scripted", tools });
    started = true;
  }
  let result = "Nothing to do.";
  let failed = false;
  try {
    if (script === "perfect") result = await perfect();
  } catch (err) {
    result = String(err);
    failed = true;
  }
  print({ type: "assistant", message: { content: [{ type: "text", text: result }] } });
  print({
    type: "result",
    subtype: failed ? "error_during_execution" : "success",
    is_error: failed,
    result,
    session_id: session,
    total_cost_usd: 0,
  });
}
await mcp?.close();
process.exit(0);
