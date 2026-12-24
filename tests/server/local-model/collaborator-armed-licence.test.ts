import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The local model with licensing really on (#2204): `GATE_ENABLED` true, a real
 * `trial.json` on disk, and NO injected `aiRefusal`, so the collaborator and
 * Claude's chat write both ask the live decision. Every other collaborator
 * licence case injects the refusal, so none would notice the live one being
 * unwired. Stands in for step 6 of #2204's hand test, skipped there because the
 * PC had no Ollama.
 *
 * `vi.hoisted` because `GATE_ENABLED` is read once at import; the trial is
 * rewritten in place, as a real expiry reads it.
 */
vi.hoisted(() => {
  process.env.TANDEM_LICENSE_GATE = "1";
});

import { getOpenDocs } from "../../../src/server/documents/registry.js";
import {
  addDoc,
  removeDoc,
  setActiveDocId,
} from "../../../src/server/documents/registry-testing.js";
import { resetForTesting as resetQueue } from "../../../src/server/events/queue.js";
import { aiRefusal } from "../../../src/server/license/ai-refusal.js";
import { GATE_ENABLED } from "../../../src/server/license/gate-flag.js";
import { trialFilePath } from "../../../src/server/license/paths.js";
import {
  type CollaboratorDeps,
  createLocalModelCollaborator,
} from "../../../src/server/local-model/collaborator.js";
import type { LoopResult } from "../../../src/server/local-model/index.js";
import { populateYDoc } from "../../../src/server/mcp/document.js";
import { getOrCreateDocument } from "../../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  Y_MAP_CHAT,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../../src/shared/origins.js";
import type { ChatMessage } from "../../../src/shared/types.js";
import { teardownFileAppDataDir } from "../../helpers/app-data-teardown.js";

const DOC = "doc-armed";
const DAY_MS = 24 * 60 * 60 * 1000;

let appDataDir: string;

beforeAll(() => {
  appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-armed-local-"));
  process.env.TANDEM_APP_DATA_DIR = appDataDir;
});

afterAll(async () => {
  delete process.env.TANDEM_LICENSE_GATE;
  await teardownFileAppDataDir();
});

function setTrial(state: "fresh" | "expired"): void {
  const firstRunAt = new Date(Date.now() - (state === "fresh" ? 0 : 15 * DAY_MS)).toISOString();
  fs.writeFileSync(trialFilePath(appDataDir), JSON.stringify({ firstRunAt }));
  // The precondition, on the live decision: a missing or misread file would
  // count as day 0 and admit.
  expect(aiRefusal()?.kind ?? null).toBe(state === "fresh" ? null : "unlicensed");
}

const chatMap = () => getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
const claudeRows = () =>
  ([...chatMap().values()] as ChatMessage[]).filter((m) => m.author === "claude");
const runState = (id: string) => (chatMap().get(id) as ChatMessage).localRun;

function clean(finalContent: string): LoopResult {
  return {
    metrics: {
      turns: 1,
      toolCalls: 0,
      jsonParseFailures: 0,
      anchorResolutionFailures: 0,
      flatOnlyAnchors: 0,
      replyFailures: 0,
      wallMs: 1,
      exit: "clean",
    },
    steps: [],
    finalContent,
    messages: [],
  };
}

function collaborator(runTurn: CollaboratorDeps["runTurn"]) {
  const collab = createLocalModelCollaborator({
    runTurn,
    resolveConfig: () => ({
      endpoint: "http://127.0.0.1:11434",
      modelId: "m",
      transport: "v1",
      agentIdentity: { provider: "local-ollama", displayName: "M" },
    }),
    subscribe: () => {},
    unsubscribe: () => {},
    chatAnswerer: () => "local",
  });
  /** The user's row, then the event it raises, then the run it starts (if any). */
  const ask = async (id: string) => {
    const row: ChatMessage = {
      id,
      author: "user",
      text: "hi",
      timestamp: Date.now(),
      read: false,
      documentId: DOC,
    };
    withBrowser(getOrCreateDocument(CTRL_ROOM), () => chatMap().set(id, row));
    collab.onEvent({
      id: `evt_${id}`,
      type: "chat:message",
      timestamp: Date.now(),
      documentId: DOC,
      payload: { messageId: id, text: "hi", replyTo: null, anchor: null },
    });
    await Promise.resolve();
    await collab.__awaitCurrent();
  };
  return ask;
}

let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetQueue();
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () => {
    chatMap().clear();
    ctrl.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_MODE, "tandem");
  });
  populateYDoc(getOrCreateDocument(DOC), "Body");
  addDoc(DOC, {
    id: DOC,
    filePath: `/tmp/${DOC}.md`,
    format: "md",
    readOnly: false,
    source: "file",
  });
  setActiveDocId(DOC);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errSpy.mockRestore();
});

const refusalLines = () =>
  errSpy.mock.calls.filter((c: unknown[]) => /\[local-model\].*unlicensed/i.test(String(c[0])));

describe("local model with the licence gate armed (#2204)", () => {
  it("the gate is really on in this file", () => {
    expect(GATE_ENABLED).toBe(true);
  });

  it("answers during the trial, and runs nothing for the next message once it has ended", async () => {
    const runTurn = vi.fn(async (opts: Parameters<CollaboratorDeps["runTurn"]>[0]) => {
      opts.onContentDelta?.("an answer");
      return clean("an answer");
    });
    const ask = collaborator(runTurn);

    setTrial("fresh");
    await ask("u1");
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(claudeRows().map((m) => m.text)).toEqual(["an answer"]);
    expect(runState("u1")?.status).toBe("replied");

    setTrial("expired");
    await ask("u2");
    await ask("u3");
    // Not merely "no chat": the chat write refuses on its own, so only the
    // turn count proves the model was never called.
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(claudeRows()).toHaveLength(1);
    expect(refusalLines()).toHaveLength(1);
  });

  it("a trial that ends after the reply's first chat write lets that reply finish", async () => {
    setTrial("fresh");
    const ask = collaborator(async (opts) => {
      opts.onContentDelta?.("first half");
      // Text reaches chat on a timer, never synchronously.
      await vi.waitFor(() => expect(claudeRows()).toHaveLength(1), { timeout: 5000 });
      setTrial("expired");
      opts.onContentDelta?.(", second half");
      return clean("first half, second half");
    });
    await ask("u1");

    expect(claudeRows().map((m) => m.text)).toEqual(["first half, second half"]);
    expect(runState("u1")?.status).toBe("replied");
  });

  it("a trial that ends before the first chat write stops the run with nothing written", async () => {
    setTrial("fresh");
    let signal: AbortSignal | undefined;
    const ask = collaborator(async (opts) => {
      signal = opts.signal;
      setTrial("expired");
      opts.onContentDelta?.("never shown");
      return clean("never shown");
    });
    await ask("u1");

    expect(claudeRows()).toEqual([]);
    expect(signal?.aborted).toBe(true);
    expect(runState("u1")).toMatchObject({ status: "stopped", reason: "aborted" });
    expect(refusalLines()).toHaveLength(1);
  });
});
