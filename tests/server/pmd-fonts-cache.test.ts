/**
 * The rebuild cache (`file-io/pmd-fonts.ts`): a failure that may have been
 * the machine's is answered as one to retry, and refused only the second
 * time; a second ask for the set being rebuilt waits for that job.
 */
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

let reply: unknown = null;
let spawned = 0;
let release: () => void = () => {};
vi.mock(import("../../src/server/file-io/pmd-pages.js"), async (orig) => {
  const real = await orig();
  return {
    ...real,
    endWorker: async () => {},
    spawnPagesWorker: () => {
      spawned++;
      const w = new EventEmitter() as EventEmitter & { postMessage: (m: { id: number }) => void };
      w.postMessage = (m) => {
        const send = () => w.emit("message", { id: m.id, ok: true, fonts: reply });
        new Promise<void>((r) => {
          release = r;
        }).then(send);
      };
      return w as never;
    },
  } as never;
});

import {
  clearPmdFontsCache,
  FAILED_AGAIN_MS,
  MACHINE_REFUSAL_MS,
  rebuiltFonts,
} from "../../src/server/file-io/pmd-fonts.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  clearPmdFontsCache();
  spawned = 0;
});

describe("rebuiltFonts", () => {
  it("refuses a set for a time-budget failure only when it fails again a minute on, and then for a while", async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    reply = { ok: false, reason: "face-time" };
    const ask = async () => {
      const p = rebuiltFonts("s", []);
      await tick();
      release();
      return p;
    };
    expect(await ask()).toEqual({ ok: false, reason: "face-time", retry: true });
    // The window's retry 2 s later, under the same load: still one to retry.
    now += 2000;
    expect(await ask()).toEqual({ ok: false, reason: "face-time", retry: true });
    now += FAILED_AGAIN_MS;
    expect(await ask()).toEqual({ ok: false, reason: "face-time" });
    expect(await rebuiltFonts("s", [])).toEqual({ ok: false, reason: "face-time" });
    expect(spawned).toBe(3);
    // Remembered for a while only.
    now += MACHINE_REFUSAL_MS;
    expect(await ask()).toEqual({ ok: false, reason: "face-time", retry: true });
    clock.mockRestore();
  });

  it("remembers a refusal the file causes at once", async () => {
    reply = { ok: false, reason: "cff", id: "a" };
    const first = rebuiltFonts("s", []);
    await tick();
    release();
    expect(await first).toEqual({ ok: false, reason: "cff", id: "a" });
    expect(await rebuiltFonts("s", [])).toEqual({ ok: false, reason: "cff", id: "a" });
    expect(spawned).toBe(1);
  });

  it("lets a second ask for the same set share the job, and tells another set busy", async () => {
    reply = { ok: true, families: {}, faces: [] };
    const a = rebuiltFonts("s", []);
    const b = rebuiltFonts("s", []);
    expect(await rebuiltFonts("t", [])).toEqual({ ok: false, reason: "busy" });
    await tick();
    release();
    expect(await a).toEqual(reply);
    expect(await b).toEqual(reply);
    expect(spawned).toBe(1);
  });
});
