import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";

import { workWaitingFor } from "../../../src/server/codex-wake/waiting.js";
import { addDoc, removeDoc } from "../../../src/server/documents/registry-testing.js";
import { ownershipChatSide } from "../../../src/server/inbox/chat-settle.js";
import { resetInbox, setWaitingWrittenSinceForTests } from "../../../src/server/inbox/state.js";
import { documentWaiting } from "../../../src/server/inbox/waiting.js";
import { populateYDoc } from "../../../src/server/mcp/document.js";
import { getOpenDocs } from "../../../src/server/mcp/document-service.js";
import { setDocOwner } from "../../../src/server/ownership/changes.js";
import { noteTransportRegistered } from "../../../src/server/ownership/lifecycle.js";
import {
  setOpenDocumentIdsSource,
  setOwnershipChatSide,
  setTransportView,
  setWaitingProbe,
} from "../../../src/server/ownership/seams.js";
import { getDocOwner } from "../../../src/server/ownership/start-or-wake.js";
import { resetOwnershipForTests } from "../../../src/server/ownership/test-seams.js";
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
  const id = String(extra.id ?? `c${clock}`);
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

/** The items as `held` or what they are unowned under, in order. */
const standing = (who: string, documents = true) =>
  workWaitingFor(who, documents).items.map((item) => item.unowned ?? "held");

describe("workWaitingFor", () => {
  it("is nothing when nothing is waiting", () => {
    openDoc("mine", ME);
    openDoc("free");
    expect(workWaitingFor(ME, true).items).toEqual([]);
  });

  it("a comment is waiting for the document's owner, and for nobody else", () => {
    const { id, ydoc } = openDoc("mine", ME);
    comment(ydoc);
    expect(workWaitingFor(ME, true).items).toEqual([
      { key: expect.stringContaining(id), documentId: id },
    ]);
    expect(workWaitingFor(OTHER, true).items).toEqual([]);
  });

  it("an item is settled only while its document is open", () => {
    const { id, ydoc } = openDoc("mine", ME);
    comment(ydoc);
    const waiting = workWaitingFor(ME, true);
    const [item] = waiting.items;
    expect(waiting.settled(item)).toBe(true);
    // Another session has it now: gone for this one.
    expect(workWaitingFor(OTHER, true).settled(item)).toBe(true);
    removeDoc(id);
    expect(workWaitingFor(ME, true).settled(item)).toBe(false);
  });

  it("an edited comment is another item; a second comment too", () => {
    const { ydoc } = openDoc("mine", ME);
    const keys = () => workWaitingFor(ME, true).items.map((item) => item.key);
    comment(ydoc, { id: "x" });
    const first = keys();
    comment(ydoc);
    expect(keys()).toHaveLength(2);
    expect(keys()).toContain(first[0]);
    const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const [key, value] = [...map.entries()][0] as [string, object];
    withBrowser(ydoc, () => map.set(key, { ...value, editedAt: clock++ }));
    expect(keys()).toHaveLength(2);
    expect(keys()).not.toContain(first[0]);
  });

  it("a comment on a document nobody owns may be taken by either, and asking claims nothing", () => {
    const { id, ydoc } = openDoc("free");
    comment(ydoc);
    for (const who of [ME, OTHER, ME]) expect(standing(who)).toEqual([`document:${id}`]);
    expect(getDocOwner(id)).toBeUndefined();
  });

  it("a private note and Claude's own comment wake nobody", () => {
    const { ydoc } = openDoc("mine", ME);
    comment(ydoc, { type: "note", audience: "private" });
    comment(ydoc, { author: "claude" });
    expect(standing(ME)).toEqual([]);
  });

  it("while only chat may reach an AI, comments wait and chat does not", () => {
    const { ydoc } = openDoc("mine", ME);
    comment(ydoc);
    expect(standing(ME, false)).toEqual([]);
    const id = message();
    expect(standing(ME, false)).toEqual([`chat:${id}`]);
  });

  it("chat about a document follows its owner; about a free one, whoever takes the document", () => {
    const mine = openDoc("mine", ME);
    const free = openDoc("free");
    message(mine.id);
    message(free.id);
    expect(standing(ME)).toEqual(["held", `document:${free.id}`]);
    expect(standing(OTHER)).toEqual([`document:${free.id}`]);
  });

  it("reports nothing while ownership is off", () => {
    const { ydoc } = openDoc("free");
    comment(ydoc);
    vi.stubEnv("TANDEM_OWNERSHIP", "");
    expect(workWaitingFor(ME, true).items).toEqual([]);
  });
});
