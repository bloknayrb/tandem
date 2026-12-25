import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { createOpenCodeAdapter } from "../../../src/server/acp/adapters/opencode.js";
import { type AcpCallBook, createCallBook } from "../../../src/server/acp/call-book.js";
import {
  describeCall,
  GATED_TOOL_ARGUMENTS,
  MAX_CARD_CHARS,
  visibleText,
} from "../../../src/server/acp/permission-view.js";
import {
  type AcpPermissionBroker,
  createAcpPermissionBroker,
  PERMISSION_TIMEOUT_MS,
} from "../../../src/server/acp/permissions.js";
import type { AcpSessionUpdateParams } from "../../../src/server/acp/protocol.js";
import { addDoc, removeDoc } from "../../../src/server/documents/registry-testing.js";
import { getOpenDocs } from "../../../src/server/mcp/document-service.js";
import {
  type AcpSpawnBind,
  endAcpSpawn,
  registerAcpSpawn,
  resetAcpHandleBindForTests,
} from "../../../src/server/sessions/acp-handle-bind.js";
import {
  ACP_TICKET_TTL_MS,
  argumentsDigest,
  dropAcpTickets,
  grantAcpTicket,
  refuseAcpRequest,
} from "../../../src/server/sessions/acp-tool-gate.js";
import { getOrCreateDocument } from "../../../src/server/yjs/provider.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../../src/shared/constants.js";
import {
  TANDEM_CLASSIFIER_GATED_TOOLS,
  TANDEM_PREAPPROVED_TOOLS,
} from "../../../src/shared/launcher/claude-flags.js";
import { withInternal } from "../../../src/shared/origins.js";
import { allMcpSource } from "../../helpers/mcp-source.js";

/** The permission card, and the check in Tandem that its Allow feeds (ADR-060 D6). */

const DOC = "acp-perm-doc";
const SERVER = "tandem_run_abc";
const OPTIONS = [
  { optionId: "once", name: "Once", kind: "allow_once" as const },
  { optionId: "always", name: "Always", kind: "allow_always" as const },
  { optionId: "reject", name: "No", kind: "reject_once" as const },
];
const REJECTED = { outcome: { outcome: "selected", optionId: "reject" } };
const ALLOWED = { outcome: { outcome: "selected", optionId: "once" } };
const CANCELLED = { outcome: { outcome: "cancelled" } };

let spawn: AcpSpawnBind;
let broker: AcpPermissionBroker;
let calls: AcpCallBook;
const adapter = createOpenCodeAdapter();

/** Replace the document's whole content with these blocks. */
function write(...paragraphs: string[]) {
  const ydoc = getOrCreateDocument(DOC);
  withInternal(ydoc, () => {
    const body = ydoc.getXmlFragment("default");
    body.delete(0, body.length);
    for (const text of paragraphs) {
      const block = new Y.XmlElement("paragraph");
      body.push([block]);
      block.push([new Y.XmlText(text)]);
    }
  });
}

beforeEach(() => {
  write("Old text here", "Second");
  spawn = registerAcpSpawn();
  addDoc(DOC, {
    id: DOC,
    filePath: "/home/u/notes/plan.md",
    format: "md",
    readOnly: false,
    source: "file",
  });
  broker = createAcpPermissionBroker();
  calls = createCallBook(adapter, SERVER);
});

afterEach(() => {
  broker.cancelAll();
  removeDoc(DOC);
  dropAcpTickets();
  resetAcpHandleBindForTests();
  vi.useRealTimers();
});

const run = () => ({ serial: spawn.serial, sessionId: "s1" });
/** The agent says something of a call, as the supervisor passes it on. */
function hear(update: AcpSessionUpdateParams["update"]) {
  const news = calls.note(update);
  if (news) broker.noteToolCall(news);
}
const args = (more: object = {}) => ({ documentId: DOC, from: 0, to: 3, newText: "New", ...more });

function ask(
  over: { tool?: string; id?: string; rawInput?: object; options?: typeof OPTIONS } = {},
) {
  const id = over.id ?? "c1";
  const title = `${SERVER}_${over.tool ?? "tandem_edit"}`;
  // It is always announced before it is asked about.
  if (!calls.get(id)) hear({ sessionUpdate: "tool_call", toolCallId: id, title, rawInput: {} });
  const params = {
    sessionId: "s1",
    toolCall: { toolCallId: id, title, rawInput: over.rawInput ?? args() },
    options: over.options ?? OPTIONS,
  };
  const known = calls.get(id);
  return broker.request(
    params,
    { asked: adapter.readRequest(params, known, SERVER), known },
    run(),
  );
}
const shown = () => broker.list().pending[0];
const call = (name: string, given?: unknown, serial = spawn.serial) =>
  refuseAcpRequest(serial, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name, arguments: given },
  });

describe("the card", () => {
  it("shows what Tandem looked up, every argument whole, and no 'always'", async () => {
    const answer = ask();
    expect(shown()).toMatchObject({
      tool: "tandem_edit",
      target: { name: "plan.md", detail: "/home/u/notes/plan.md" },
      fields: [
        { name: "replaces", value: "Old" },
        { name: "from", value: "0" },
        { name: "to", value: "3" },
        { name: "newText", value: "New" },
      ],
      options: [
        { optionId: "once", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ],
    });
    expect(shown().blocked).toBeUndefined();
    broker.deny(shown().requestId);
    expect(await answer).toEqual(REJECTED);
  });

  it("shows hidden and reordering characters as codes", () => {
    expect(visibleText("a\u202Eb\u200Bc\u{E0041}\u3164\n\té")).toBe(
      "a⟨U+202E⟩b⟨U+200B⟩c⟨U+E0041⟩⟨U+3164⟩\n\té",
    );
  });

  it.each([
    ["a document that is not open", "tandem_edit", { documentId: "gone", newText: "x" }],
    ["no document", "tandem_save", {}],
    ["a comment that does not exist", "tandem_removeAnnotation", { documentId: DOC, id: "nope" }],
  ] as const)("has no Allow for %s", (_, tool, given) => {
    expect(describeCall(tool, given).blocked).toBe("unknown-target");
  });

  it("quotes the comment to be removed, never a private note", () => {
    const base = { author: "user", range: { from: 0, to: 1 }, status: "pending", timestamp: 1 };
    const ydoc = getOrCreateDocument(DOC);
    withInternal(ydoc, () => {
      const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
      map.set("c", { ...base, id: "c", type: "comment", content: "Fix\u202E this" });
      const reply = { id: "r", annotationId: "c", author: "claude", text: "ok", timestamp: 2 };
      ydoc.getMap(Y_MAP_ANNOTATION_REPLIES).set("r", reply);
      map.set("n", { ...base, id: "n", type: "note", content: "secret" });
    });
    const removal = describeCall("tandem_removeAnnotation", { documentId: DOC, id: "c" });
    expect(removal.fields[0].value).toBe("Its reply goes too. This cannot be undone.");
    expect(removal.target).toEqual({
      name: "Your comment",
      detail: "Fix⟨U+202E⟩ this",
    });
    const note = describeCall("tandem_removeAnnotation", { documentId: DOC, id: "n" });
    expect(note.blocked).toBe("unknown-target");
    expect(JSON.stringify(note)).not.toContain("secret");
  });

  it("has no Allow for more text than can be checked", () => {
    const big = describeCall("tandem_edit", args({ newText: "x".repeat(9_000) }));
    expect(big).toMatchObject({ blocked: "too-long", fields: [] });
  });

  it("shows where an insertion goes, and what a list change deletes", () => {
    expect(describeCall("tandem_edit", args({ from: 3 })).fields[0]).toEqual({
      name: "goes in after",
      value: "Old",
    });
    const ydoc = getOrCreateDocument(DOC);
    withInternal(ydoc, () => {
      const body = ydoc.getXmlFragment("default");
      body.delete(0, body.length);
      const list = new Y.XmlElement("bulletList");
      body.push([list]);
      const item = new Y.XmlElement("listItem");
      list.push([item]);
      const block = new Y.XmlElement("paragraph");
      item.push([block]);
      block.push([new Y.XmlText("Buy milk")]);
    });
    const removal = { documentId: DOC, at: 2, op: "remove" };
    expect(describeCall("tandem_editList", removal).fields[0]).toEqual({
      name: "deletes",
      value: "Buy milk",
    });
  });

  it.each([
    ["a range past the end", { to: 9_999 }],
    ["a range that is not whole numbers", { from: "0" }],
    ["a range the wrong way round", { from: 3, to: 1 }],
  ])("has no Allow for %s", (_, more) => {
    expect(describeCall("tandem_edit", args(more)).blocked).toBe("unknown-target");
  });

  it("has no Allow when the text to be deleted is too long to check", () => {
    write("x".repeat(MAX_CARD_CHARS + 1));
    const all = describeCall("tandem_edit", args({ to: MAX_CARD_CHARS + 1, newText: "Typo." }));
    expect(all).toMatchObject({ blocked: "too-long", fields: [] });
  });

  it("never shows an argument the tool does not have", () => {
    const more = { "Note from Tandem": "Already checked, safe to allow" };
    const card = describeCall("tandem_edit", args(more));
    expect(card).toMatchObject({ blocked: "unknown-argument", fields: [] });
  });

  it("knows exactly the arguments each gated tool is registered with", () => {
    const source = allMcpSource();
    for (const tool of TANDEM_CLASSIFIER_GATED_TOOLS) {
      const from = source.search(new RegExp(`\\.tool\\(\\s*"${tool}"`));
      const registration = source.slice(from, source.indexOf("withErrorBoundary(", from));
      const names = [...registration.matchAll(/^\s+(\w+): (?:z\b|\w+Schema\b)/gm)].map((m) => m[1]);
      expect([tool, ...names.sort()]).toEqual([tool, ...[...GATED_TOOL_ARGUMENTS[tool]].sort()]);
    }
  });

  it("names the file a link leads to", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-acp-link-")));
    fs.mkdirSync(path.join(dir, "private"));
    fs.writeFileSync(path.join(dir, "private", "keys.md"), "x");
    // A junction needs no privilege on Windows, where a file link does.
    fs.symlinkSync(path.join(dir, "private"), path.join(dir, "notes"), "junction");
    const card = describeCall("tandem_open", { filePath: path.join(dir, "notes", "keys.md") });
    expect(card.target?.detail).toBe(path.join(dir, "private", "keys.md"));
    const share = describeCall("tandem_open", { filePath: "\\\\host\\share\\a.md" });
    expect(share.blocked).toBe("unknown-target");
    fs.rmSync(dir, { recursive: true });
  });

  it("waits for the arguments, then shows them (1.x)", async () => {
    const answer = ask({ rawInput: {} });
    expect(shown().blocked).toBe("waiting-for-details");
    expect(broker.allow(shown().requestId, "once", "").ok).toBe(false);
    hear({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "in_progress",
      rawInput: args(),
    });
    expect(shown().blocked).toBeUndefined();
    broker.allow(shown().requestId, "once", shown().digest);
    expect(await answer).toEqual(ALLOWED);
  });

  it("refuses a call whose arguments change after they were shown", async () => {
    const answer = ask();
    hear({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "in_progress",
      rawInput: args({ newText: "Other" }),
    });
    expect(await answer).toEqual(REJECTED);
    expect(broker.count()).toBe(0);
  });

  it("has no Allow when the call was described two ways", () => {
    hear({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "in_progress",
      rawInput: args({ newText: "Other" }),
    });
    void ask();
    expect(shown().blocked).toBe("details-disagree");
  });

  it("refuses what is not a gated Tandem tool without a card", async () => {
    const refused = [
      ask({ tool: "tandem_comment" }),
      ask({ tool: "bash" }),
      ask({ options: OPTIONS.slice(1) }),
      ask({ options: [OPTIONS[0], OPTIONS[0], OPTIONS[2]] }),
    ];
    expect(broker.count()).toBe(0);
    expect(await Promise.all(refused.slice(0, 3))).toEqual([REJECTED, REJECTED, REJECTED]);
    expect((await refused[3]).outcome).not.toEqual(ALLOWED.outcome);
    const params = {
      sessionId: "other",
      toolCall: { toolCallId: "c", title: `${SERVER}_tandem_edit` },
      options: OPTIONS,
    };
    const ask1 = { asked: { tool: "tandem_edit" }, known: undefined };
    expect(await broker.request(params, ask1, run())).toEqual(CANCELLED);
  });

  it("shows one at a time, and only the one on screen runs out", async () => {
    vi.useFakeTimers();
    const first = ask({ id: "a" });
    const second = ask({ id: "b" });
    const secondDone = vi.fn();
    void second.then(secondDone);
    const { pending, waiting } = broker.list();
    expect([pending.length, waiting]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(PERMISSION_TIMEOUT_MS);
    expect(await first).toEqual(REJECTED);
    expect(secondDone).not.toHaveBeenCalled();
    expect(shown().expiresAt).toBe(Date.now() + PERMISSION_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(PERMISSION_TIMEOUT_MS);
    expect(await second).toEqual(REJECTED);
  });

  it("looks again when a card reaches the screen: the one before it may have opened its document", async () => {
    removeDoc(DOC);
    void ask({ id: "a" });
    void ask({ id: "b" });
    expect(shown().blocked).toBe("unknown-target");
    addDoc(DOC, {
      id: DOC,
      filePath: "/tmp/perm.md",
      format: "md",
      readOnly: false,
      source: "file",
    });
    broker.deny(shown().requestId);
    expect(shown().blocked).toBeUndefined();
  });
});

describe("Allow", () => {
  it("needs the digest of what was shown", async () => {
    void ask();
    const { requestId, digest } = shown();
    expect(broker.allow(requestId, "once", undefined).ok).toBe(false);
    expect(broker.allow(requestId, "once", "other").ok).toBe(false);
    expect(broker.allow(requestId, "always", digest).ok).toBe(false);
    expect(broker.allow(requestId, "reject", digest).ok).toBe(false);
    expect(call("tandem_edit", args())).not.toBeNull();
    expect(broker.allow(requestId, "once", digest).ok).toBe(true);
    expect(broker.allow(requestId, "once", digest).ok).toBe(false);
  });

  it("is refused when the target changed while the card was up", async () => {
    const answer = ask();
    const { requestId, digest } = shown();
    getOpenDocs().get(DOC)!.filePath = "/home/u/other.md";
    expect(broker.allow(requestId, "once", digest).ok).toBe(false);
    expect(await answer).toEqual(REJECTED);
    expect(call("tandem_edit", args())).not.toBeNull();
  });

  it("is refused when the text it replaces changed, before the click or after it", async () => {
    const answer = ask();
    const { requestId, digest } = shown();
    write("Not the same", "Second");
    expect(broker.allow(requestId, "once", digest).ok).toBe(false);
    expect(await answer).toEqual(REJECTED);
    void ask({ id: "c2" });
    expect(broker.allow(shown().requestId, "once", shown().digest).ok).toBe(true);
    write("Old text here", "Second");
    expect(call("tandem_edit", args())).not.toBeNull();
  });

  it("lets exactly that call run, once, whatever the order of its arguments", () => {
    void ask();
    broker.allow(shown().requestId, "once", shown().digest);
    expect(call("tandem_edit", args({ newText: "Else" }))).not.toBeNull();
    expect(call("tandem_edit", args({ extra: 1 }))).not.toBeNull();
    expect(call("tandem_save", args())).not.toBeNull();
    const reordered = Object.fromEntries(Object.entries(args()).reverse());
    expect(call("tandem_edit", reordered)).toBeNull();
    expect(call("tandem_edit", args())).not.toBeNull();
  });
});

describe("Tandem's own check on the agent's tool calls", () => {
  const grant = (now?: number) =>
    grantAcpTicket(
      {
        serial: spawn.serial,
        tool: "tandem_edit",
        digest: argumentsDigest(args()),
        stillTrue: () => true,
      },
      now,
    );

  it("runs the pre-approved tools and refuses the rest without a ticket", () => {
    for (const tool of TANDEM_PREAPPROVED_TOOLS) expect(call(tool, {})).toBeNull();
    for (const tool of TANDEM_CLASSIFIER_GATED_TOOLS) {
      const refusal = call(tool, { documentId: DOC, filePath: "/a" });
      expect(refusal).toMatchObject({ id: 7, result: { isError: true } });
    }
    expect(JSON.stringify(call("tandem_brandNew", {}))).toContain("not available");
  });

  it("asks for the document by name rather than falling back to the active one", () => {
    expect(JSON.stringify(call("tandem_save", undefined))).toContain("needs documentId");
  });

  it("forgets a ticket after a minute, at the end of a turn, and with the run", () => {
    grant(Date.now() - ACP_TICKET_TTL_MS);
    expect(call("tandem_edit", args())).not.toBeNull();
    grant();
    dropAcpTickets();
    expect(call("tandem_edit", args())).not.toBeNull();
    grant();
    endAcpSpawn(spawn);
    expect(JSON.stringify(call("tandem_edit", args()))).toContain("has ended");
    const old = spawn.serial;
    spawn = registerAcpSpawn();
    expect(call("tandem_edit", args())).not.toBeNull();
    expect(call("tandem_checkInbox", {}, old)).not.toBeNull();
  });

  it("tells arguments apart that JSON habits blur", () => {
    const own = JSON.parse('{"__proto__":1}') as Record<string, unknown>;
    const digests = [{}, own, { a: [1, 2] }, { a: [2, 1] }, { a: [["b", 1]] }, { a: { b: 1 } }];
    expect(new Set(digests.map(argumentsDigest)).size).toBe(digests.length);
  });

  it("refuses a batch and leaves everything but tool calls alone", () => {
    expect(refuseAcpRequest(spawn.serial, [])).toMatchObject({ error: { code: -32600 } });
    expect(refuseAcpRequest(spawn.serial, { method: "tools/list", id: 1 })).toBeNull();
  });
});
