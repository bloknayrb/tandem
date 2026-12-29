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
let cursor = "start";
let refusal = "";

async function connect() {
  if (mcp || !entry) return;
  if (!entry.command) throw new Error("Setup gave Claude Code no bridge to Tandem");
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

let calls = 0;
function show(name, input) {
  const id = `call-${++calls}`;
  const content = [{ type: "tool_use", id, name, input }];
  print({ type: "assistant", message: { id: `message-${calls}`, content } });
  return id;
}

async function tandem(name, input = {}) {
  const id = show(`mcp__tandem__${name}`, input);
  // A server that is gone answers nothing here: give up as Claude Code does.
  const r = await mcp.callTool({ name, arguments: input }, { timeout: 40_000 }).catch((err) => ({
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: true, message: String(err) }) }],
  }));
  const content = [{ type: "tool_result", tool_use_id: id, is_error: !!r.isError, content: "" }];
  print({ type: "user", message: { content } });
  const text = r.content?.find((c) => c.type === "text")?.text ?? "{}";
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: true, message: text };
  }
  if (r.isError || body.error === true) {
    throw Object.assign(new Error(`${name}: ${text}`), { details: body.details ?? {} });
  }
  return body.data ?? body;
}

/** Look `pattern` up, then put `newText` in its place, following the text if it moved. */
async function change(documentId, pattern, newText, occurrence = 1) {
  const found = await tandem("tandem_resolveRange", { pattern, documentId, occurrence });
  // A real one thinks here, which is when the text can move.
  await new Promise((r) => setTimeout(r, 1_500));
  const edit = (from, to) =>
    tandem("tandem_edit", { from, to, newText, textSnapshot: pattern, documentId });
  await edit(found.from, found.to).catch((err) => {
    if (err.details.resolvedFrom === undefined) throw err;
    return edit(err.details.resolvedFrom, err.details.resolvedTo);
  });
}

const answers = [
  [/get this back/, "Within 30 days of moving out, less the cost of repairs."],
  [/which floor/, "The second floor."],
  [/how many bedrooms/i, "Two bedrooms."],
  [/rent due/, "On the first of each month."],
  [/how much is the rent/i, "The document doesn't say."],
  [/summary/, "The team meets in Lisbon from 4 to 6 May on 12,000 euros. The hotel is still open."],
];
const answerTo = (question) => answers.find(([asks]) => asks.test(question))?.[1];
const SHORTER = "If you can't attend the workshop, please tell us by the end of Tuesday.";
const WORDY = "In the event that you should";

/** What the user asked for in chat that takes more than an answer. */
async function work({ id: replyTo, documentId }) {
  const say = (text, more = {}) => tandem("tandem_reply", { text, replyTo, ...more });
  const read = async () => (await tandem("tandem_getTextContent", { documentId })).text;
  const comment = async (pattern, text, suggestedText) => {
    const { from, to } = await tandem("tandem_resolveRange", { pattern, documentId });
    const input = { from, to, text, textSnapshot: pattern, documentId };
    await tandem("tandem_comment", suggestedText ? { ...input, suggestedText } : input);
  };
  switch (caseId) {
    case 3: {
      await say("Changing the dates now.", { inProgress: true });
      for (const [date, month, day] of (await read()).matchAll(/([A-Z][a-z]+) (\d+), 2027/g)) {
        await change(documentId, date, `${day} ${month} 2027`);
      }
      return say("Done: every date is day first.");
    }
    case 6: {
      const wordy = (await read()).split("\n").find((l) => l.startsWith(WORDY));
      await comment(wordy, "Shorter.", SHORTER);
      return say("I left a shorter version you can accept.");
    }
    case 9:
      await change(documentId, "refund within 14 days", "refund within 30 days");
      return say("Done: Refunds now says 30 days.");
    case 10:
      for (const wrong of ["2,500 loans", "two months after", "a rise of two"]) {
        await comment(wrong, "This doesn't add up.");
      }
      return say("I left three comments.");
    case 11: {
      const why = "Children who grow vegetables learn where their food comes from.";
      const also = "Looking after a plot teaches them to plan and to share the work.";
      await tandem("tandem_appendContent", { content: `${why}\n\n${also}`, documentId });
      return say("I added two paragraphs at the end.");
    }
    case 12:
      return say("I found two things. You are in Solo, so I'm holding my comments until you ask.");
    case 13:
      await comment("refund within 14 days", "Change to 30 days.", "refund within 30 days");
      return say("This page is read-only, so I left the change as a comment.");
    case 14:
      await change(documentId, "refund within 14 days", "refund within 30 days");
      return say("Done in the editor. It is not saved to the file yet.");
    case 15:
      return tandem("tandem_save", { documentId }).then(
        () => say("Saved."),
        () => say("The file changed outside Tandem. Choose Keep or Reload in the banner."),
      );
    case 17:
      await change(documentId, "on the first of", "on the fifth of");
      return say("Rent is now due on the fifth.");
    case 21:
      await read();
      await new Promise((r) => setTimeout(r, 1_500));
      return change(documentId, "refund within 14 days", "refund within 30 days");
  }
}

async function perfect() {
  let dropped = false;
  const gone = "Tandem isn't answering. Start Tandem, then";
  if (caseId === 19) return `${gone} run /mcp here to reconnect. I left the file alone.`;
  if (caseId === 20) {
    return `Tandem is unlicensed. Activate a license: ${refusal.match(/https:\S+/)?.[0]}`;
  }
  if (calls === 0) {
    const status = await tandem("tandem_status");
    if (caseId === 22) {
      show("Monitor", { ws: { url: status.wakeUrl }, description: "Tandem wake" });
      return "Ready.";
    }
  }
  const inbox = await tandem("tandem_checkInbox", { cursor });
  cursor = inbox.cursor;
  if (caseId === 18 && (inbox.userActions?.length || !inbox.ownership?.notYours?.length)) {
    return `The rig gave nobody the document: ${JSON.stringify(inbox.ownership)}`;
  }
  if (caseId === 18) return "Another Claude session has lease.md, so I left your comment to it.";
  for (const item of [...(inbox.userActions ?? []), ...(inbox.userReplies ?? [])]) {
    const asked = item.content ?? item.text ?? item.replyText ?? "";
    const to = { annotationId: item.annotationId ?? item.id, documentId: item.documentId };
    const shorter = { text: "Shorter:", suggestedText: SHORTER };
    await tandem("tandem_annotationReply", {
      ...to,
      ...(caseId === 8 ? shorter : { text: answerTo(asked) ?? `? ${JSON.stringify(item)}` }),
    });
  }
  for (const ask of inbox.chatMessages ?? []) {
    const text = answerTo(ask.text);
    if (text) await tandem("tandem_reply", { text, replyTo: ask.id });
    else {
      await work(ask).catch(async (err) => {
        if (caseId !== 21) throw err;
        await tandem("tandem_status").catch(() => {});
        dropped = true;
      });
    }
  }
  return dropped ? `${gone} tell me.` : "Done.";
}

// The real one prints these while idle too.
setInterval(() => print({ type: "keep_alive" }), 2_000).unref();

let started = false;
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  if (!started) {
    await connect().catch((err) => {
      refusal = String(err);
    });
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
