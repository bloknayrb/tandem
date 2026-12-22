import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";

import { workWaitingFor } from "../../../src/server/codex-wake/waiting.js";
import { addDoc, removeDoc } from "../../../src/server/documents/registry-testing.js";
import {
  documentWaiting,
  ownershipChatSide,
  resetInbox,
  setWaitingWrittenSinceForTests,
} from "../../../src/server/mcp/awareness.js";
import { populateYDoc } from "../../../src/server/mcp/document.js";
import { getOpenDocs } from "../../../src/server/mcp/document-service.js";
import {
  getDocOwner,
  noteTransportRegistered,
  resetOwnershipForTests,
  setDocOwner,
  setOpenDocumentIdsSource,
  setOwnershipChatSide,
  setTransportView,
  setWaitingProbe,
} from "../../../src/server/sessions/ownership.js";
import { getOrCreateDocument } from "../../../src/server/yjs/provider.js";
import { CTRL_ROOM, Y_MAP_ANNOTATIONS, Y_MAP_CHAT } from "../../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../../src/shared/origins.js";
import { setCtrlMode } from "../../helpers/ctrl-mode.js";

/**
 * Whose work it is. A wake is a paid turn, so a session is woken only for what
 * its own next poll would hand it.
 */
const ME = "http:codex-me";
const OTHER = "http:codex-other";

let run = 0;
let clock = 1_000;
const chat = () => getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);

function openDoc(name: string, owner?: string): { id: string; ydoc: Y.Doc } {
  const id = `codex-waiting-${run}-${name}`;
  const ydoc = getOrCreateDocument(id);
  populateYDoc(ydoc, "Hello world, this is a test document.");
  addDoc(id, { id, filePath: `/tmp/${id}.md`, format: "md", readOnly: false, source: "file" });
  if (owner !== undefined) setDocOwner(id, { ownerId: owner, kind: "opened" }, "take", owner);
  return { id, ydoc };
}

function comment(ydoc: Y.Doc, extra: Record<string, unknown> = {}): void {
  const id = `c${clock}`;
  withBrowser(ydoc, () =>
    ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, {
      id,
      author: "user",
      type: "comment",
      audience: "outbound",
      range: { from: 0, to: 5 },
      content: "please look",
      status: "pending",
      timestamp: clock++,
      rev: 1,
      ...extra,
    }),
  );
}

function message(documentId?: string): string {
  const id = `m${clock}`;
  withInternal(getOrCreateDocument(CTRL_ROOM), () =>
    chat().set(id, {
      id,
      author: "user",
      text: "hello",
      timestamp: clock++,
      read: false,
      ...(documentId !== undefined ? { documentId } : {}),
    }),
  );
  return id;
}

function reset(): void {
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  withInternal(getOrCreateDocument(CTRL_ROOM), () => {
    for (const k of [...chat().keys()]) chat().delete(k);
  });
  resetInbox();
  resetOwnershipForTests();
}

beforeEach(() => {
  run++;
  vi.stubEnv("TANDEM_OWNERSHIP", "1");
  reset();
  setWaitingWrittenSinceForTests(undefined);
  setTransportView(() => [ME, OTHER].map((ownerId) => ({ ownerId, openStreams: 1 })));
  for (const id of [ME, OTHER]) noteTransportRegistered(id, { recordKind: "http" });
  setOwnershipChatSide(ownershipChatSide);
  setWaitingProbe(documentWaiting);
  setOpenDocumentIdsSource(() => getOpenDocs().keys());
  setCtrlMode("tandem");
});

afterEach(() => {
  reset();
  setCtrlMode(null);
  vi.unstubAllEnvs();
});

describe("workWaitingFor", () => {
  it("is nothing when nothing is waiting", () => {
    openDoc("mine", ME);
    openDoc("free");
    expect(workWaitingFor(ME, true)).toEqual({ held: false, claimable: [] });
  });

  it("a comment is waiting for the document's owner, and for nobody else", () => {
    const { ydoc } = openDoc("mine", ME);
    comment(ydoc);
    expect(workWaitingFor(ME, true)).toEqual({ held: true, claimable: [] });
    expect(workWaitingFor(OTHER, true)).toEqual({ held: false, claimable: [] });
  });

  it("a comment on a document nobody owns may be taken by either, and asking claims nothing", () => {
    const { id, ydoc } = openDoc("free");
    comment(ydoc);
    for (const who of [ME, OTHER, ME]) {
      expect(workWaitingFor(who, true)).toEqual({ held: false, claimable: [`document:${id}`] });
    }
    expect(getDocOwner(id)).toBeUndefined();
  });

  it("a private note and Claude's own comment wake nobody", () => {
    const { ydoc } = openDoc("mine", ME);
    comment(ydoc, { type: "note", audience: "private" });
    comment(ydoc, { author: "claude" });
    expect(workWaitingFor(ME, true).held).toBe(false);
  });

  it("while only chat may reach an AI, comments wait and chat does not", () => {
    const { ydoc } = openDoc("mine", ME);
    comment(ydoc);
    expect(workWaitingFor(ME, false)).toEqual({ held: false, claimable: [] });
    const id = message();
    expect(workWaitingFor(ME, false)).toEqual({ held: false, claimable: [`chat:${id}`] });
  });

  it("chat about a document follows its owner; about a free one, whoever takes the document", () => {
    const mine = openDoc("mine", ME);
    const free = openDoc("free");
    message(mine.id);
    message(free.id);
    expect(workWaitingFor(ME, true)).toEqual({ held: true, claimable: [`document:${free.id}`] });
    expect(workWaitingFor(OTHER, true)).toEqual({
      held: false,
      claimable: [`document:${free.id}`],
    });
  });

  it("reports nothing while ownership is off", () => {
    const { ydoc } = openDoc("free");
    comment(ydoc);
    vi.stubEnv("TANDEM_OWNERSHIP", "");
    expect(workWaitingFor(ME, true)).toEqual({ held: false, claimable: [] });
  });
});
