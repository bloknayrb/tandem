// @vitest-environment happy-dom

import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { createYjsSync, type YjsSyncState } from "../../src/client/hooks/yjsSync.svelte";
import { CTRL_ROOM, Y_MAP_DOCUMENT_META, Y_MAP_STORE_READ_ONLY } from "../../src/shared/constants";
import { withInternal } from "../../src/shared/origins";

/**
 * `createYjsSync().storeReadOnly` (#2631): what the "annotations won't be
 * saved" banner is drawn from. The banner's own test passes the value in as a
 * prop, so nothing noticed when the hook stopped reading it. Both reads are
 * driven here through the real hook: the one at bootstrap and the observer.
 */
const net = vi.hoisted(() => ({
  /** Runs inside the provider's constructor: state that is there before the hook wires its observer. */
  seed: null as ((doc: Y.Doc) => void) | null,
  docs: new Map<string, Y.Doc>(),
}));

vi.mock("@hocuspocus/provider", () => ({
  HocuspocusProvider: class {
    constructor(config: { name: string; document: Y.Doc }) {
      net.docs.set(config.name, config.document);
      net.seed?.(config.document);
    }
    on() {}
    off() {}
    destroy() {}
  },
}));

const setReadOnly = (doc: Y.Doc, value: boolean) =>
  withInternal(doc, () => doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_STORE_READ_ONLY, value));

let sync: YjsSyncState | null = null;

async function start(): Promise<YjsSyncState> {
  const started = createYjsSync();
  sync = started;
  await vi.waitFor(() => expect(started.bootstrapYdoc).not.toBeNull());
  return started;
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ generationId: "gen-1" }) })),
  );
});

afterEach(() => {
  sync?.destroy();
  sync = null;
  net.seed = null;
  net.docs.clear();
  vi.unstubAllGlobals();
});

describe("createYjsSync storeReadOnly", () => {
  it("reads a lock that is already there when the control room is wired", async () => {
    net.seed = (doc) => setReadOnly(doc, true);
    expect((await start()).storeReadOnly).toBe(true);
  });

  it("follows the lock being taken and released", async () => {
    const state = await start();
    const ctrl = net.docs.get(CTRL_ROOM)!;
    expect(state.storeReadOnly).toBe(false);

    setReadOnly(ctrl, true);
    flushSync();
    expect(state.storeReadOnly).toBe(true);

    setReadOnly(ctrl, false);
    flushSync();
    expect(state.storeReadOnly).toBe(false);
  });
});
