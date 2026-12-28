/**
 * #1899: `POST /api/mode/release` with `{"wake": false}` — the release a window
 * sends when it ADOPTED Tandem from another window. It clears the held markers
 * (so the Held pills stop claiming Claude can't see what pull already serves)
 * and tells Claude nothing: no monitor wake, no Solo-release start-or-wake.
 * Only the user's own toggle pushes the held work to Claude.
 *
 * Its own file because it mocks `noteSoloReleased`, the start-or-wake seam,
 * which `mode-release.test.ts` runs for real.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock("../../src/server/ownership/start-or-wake.js", async (importOriginal) => {
  const { forwardingMock } = await import("../helpers/forwarding-mock.js");
  return forwardingMock(await importOriginal<object>(), { noteSoloReleased: vi.fn() });
});

import { getOpenDocs } from "../../src/server/documents/registry.js";
import { addDoc, removeDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { resetForTesting, subscribe, unsubscribe } from "../../src/server/events/queue.js";
import type { TandemEvent } from "../../src/server/events/types.js";
import {
  _resetModeReleaseForTesting,
  handleModeRelease,
} from "../../src/server/mcp/routes/mode-release.js";
import { dropRestoredModeLiveness } from "../../src/server/mode-liveness.js";
import { noteSoloReleased } from "../../src/server/ownership/start-or-wake.js";
import { restoreCtrlDoc } from "../../src/server/session/manager.js";
import { getOrCreateDocument } from "../../src/server/yjs/provider.js";
import {
  CTRL_ROOM,
  Y_MAP_ANNOTATIONS,
  Y_MAP_MODE,
  Y_MAP_MODE_LIVE,
  Y_MAP_USER_AWARENESS,
} from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";

const DOC_ID = "mode-release-quiet-doc";

function req(body: unknown): Request {
  return {
    headers: { origin: "http://127.0.0.1:5173" },
    socket: { remoteAddress: "127.0.0.1" },
    body,
  } as unknown as Request;
}

function res(): { res: Response; captured: { status: number; body: any } } {
  const captured = { status: 200, body: undefined as any };
  const r = {
    status(code: number) {
      captured.status = code;
      return r;
    },
    json(body: unknown) {
      captured.body = body;
      return r;
    },
  } as unknown as Response;
  return { res: r, captured };
}

function setMode(mode: string | undefined) {
  const ctrl = getOrCreateDocument(CTRL_ROOM);
  withInternal(ctrl, () => {
    const aw = ctrl.getMap(Y_MAP_USER_AWARENESS);
    if (mode === undefined) aw.delete(Y_MAP_MODE);
    else aw.set(Y_MAP_MODE, mode);
  });
}

function seedHeld(): Y.Doc {
  const doc = getOrCreateDocument(DOC_ID);
  addDoc(DOC_ID, {
    id: DOC_ID,
    filePath: `/tmp/${DOC_ID}.md`,
    format: "md",
    readOnly: false,
    source: "file",
  });
  setActiveDocId(DOC_ID);
  withInternal(doc, () => {
    doc.getMap(Y_MAP_ANNOTATIONS).set("a1", {
      id: "a1",
      author: "user",
      type: "comment",
      range: { from: 0, to: 5 },
      content: "held comment",
      status: "pending",
      timestamp: 1,
      rev: 1,
      heldInSolo: true,
    });
  });
  return doc;
}

function wakes(run: () => void): number {
  const events: TandemEvent[] = [];
  const cb = (e: TandemEvent) => events.push(e);
  subscribe(cb, "external");
  try {
    run();
  } finally {
    unsubscribe(cb);
  }
  return events.filter(
    (e) => e.type === "annotation:created" && e.payload.annotationId.startsWith("wake_"),
  ).length;
}

beforeEach(() => {
  resetForTesting();
  for (const id of [...getOpenDocs().keys()]) removeDoc(id);
  setActiveDocId(null);
  vi.mocked(noteSoloReleased).mockClear();
  _resetModeReleaseForTesting();
});

afterEach(() => {
  resetForTesting();
  setMode(undefined);
});

describe("handleModeRelease with wake:false (#1899)", () => {
  it("clears the markers and tells Claude nothing", () => {
    const doc = seedHeld();
    setMode("tandem");
    const { res: r, captured } = res();
    expect(wakes(() => handleModeRelease(req({ wake: false }), r))).toBe(0);

    expect(captured.body.data.released).toBe(1);
    const a1 = doc.getMap(Y_MAP_ANNOTATIONS).get("a1") as Record<string, unknown>;
    expect(a1.heldInSolo).toBeUndefined();
    expect(noteSoloReleased).not.toHaveBeenCalled();
  });

  it("keeps the full release for every other body, a missing one included", () => {
    // The flag can only make the route do less; anything but an exact `false`
    // is the user's toggle. A `text/plain` POST leaves `req.body` undefined.
    for (const body of [{}, undefined, { wake: "false" }, { wake: 0 }, { wake: true }]) {
      seedHeld();
      setMode("tandem");
      vi.mocked(noteSoloReleased).mockClear();
      expect(wakes(() => handleModeRelease(req(body), res().res))).toBe(1);
      expect(noteSoloReleased).toHaveBeenCalledTimes(1);
    }
  });

  it("does not swallow the wake owed to the user's own toggle", () => {
    // The user toggles in window A; A's POST takes the 409 retry while window B
    // adopts and its quiet release clears every marker. A's retry then releases
    // nothing, and still wakes Claude once for the toggle. Once only.
    seedHeld();
    setMode("tandem");
    expect(wakes(() => handleModeRelease(req({ wake: false }), res().res))).toBe(0);
    expect(wakes(() => handleModeRelease(req({}), res().res))).toBe(1);
    expect(wakes(() => handleModeRelease(req({}), res().res))).toBe(0);
  });

  it("owes the wake only briefly, so a much later toggle wakes nothing", () => {
    vi.useFakeTimers();
    try {
      seedHeld();
      setMode("tandem");
      expect(wakes(() => handleModeRelease(req({ wake: false }), res().res))).toBe(0);
      vi.advanceTimersByTime(60_000);
      expect(wakes(() => handleModeRelease(req({}), res().res))).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("has nothing owed when the quiet release cleared nothing", () => {
    seedHeld();
    setMode("tandem");
    expect(wakes(() => handleModeRelease(req({}), res().res))).toBe(1);
    expect(wakes(() => handleModeRelease(req({ wake: false }), res().res))).toBe(0);
    expect(wakes(() => handleModeRelease(req({}), res().res))).toBe(0);
  });

  it("drops the previous run's liveness before the restore sweeps that could throw past it", () => {
    // Ordering pin: the drop runs right after the #2360 strip (which must stay
    // first, pinned in its own suite) and before every other sweep that could
    // throw past it and leave the previous run's mode reading as live.
    const src = readFileSync(
      join(import.meta.dirname, "../../src/server/session/manager.ts"),
      "utf8",
    );
    const body = src.slice(src.indexOf("export function restoreCtrlDoc"));
    const apply = body.indexOf("Y.applyUpdate(");
    const drop = body.indexOf("dropRestoredModeLiveness(doc)");
    const strip = body.indexOf("stripUntrustedChatSettles(doc)");
    const rest = ["foldChatStream(doc)", "clearChatDelivered(doc)", "dropPublishedOwnership(doc)"];
    expect(apply).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(strip);
    expect(strip).toBeGreaterThan(apply);
    for (const sweep of rest) {
      expect(body.indexOf(sweep)).toBeGreaterThan(drop);
    }
  });

  it("still refuses with 409 when the room does not read Tandem", () => {
    seedHeld();
    setMode("solo");
    const { res: r, captured } = res();
    handleModeRelease(req({ wake: false }), r);
    expect(captured.status).toBe(409);
    expect(captured.body.error).toBe("MODE_NOT_TANDEM");
  });
});

describe("the restored mode is not live (#1899)", () => {
  function snapshotWith(live: boolean): string {
    const prev = new Y.Doc();
    const aw = prev.getMap(Y_MAP_USER_AWARENESS);
    aw.set(Y_MAP_MODE, "tandem");
    if (live) aw.set(Y_MAP_MODE_LIVE, true);
    return Buffer.from(Y.encodeStateAsUpdate(prev)).toString("base64");
  }

  it("drops the previous run's liveness on restore and keeps the mode", () => {
    const ctrl = new Y.Doc();
    restoreCtrlDoc(ctrl, snapshotWith(true));
    const aw = ctrl.getMap(Y_MAP_USER_AWARENESS);
    expect(aw.get(Y_MAP_MODE)).toBe("tandem");
    expect(aw.has(Y_MAP_MODE_LIVE)).toBe(false);
  });

  it("opens no transaction when there is nothing to drop", () => {
    const ctrl = new Y.Doc();
    restoreCtrlDoc(ctrl, snapshotWith(false));
    let transactions = 0;
    ctrl.on("afterTransaction", () => transactions++);
    dropRestoredModeLiveness(ctrl);
    expect(transactions).toBe(0);
  });
});
