// @vitest-environment happy-dom
/** The desktop app's Quit never fires `beforeunload`, so it is told what quitting would lose. */
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

const calls: unknown[] = [];
let finish: Array<() => void> = [];
const tauri = vi.hoisted(() => ({ present: true }));

vi.mock("../../src/client/tauri/runtime.js", () => ({ isTauriRuntime: () => tauri.present }));
vi.mock("../../src/client/tauri/invoke.js", () => ({
  loadInvoke: async () => (cmd: string, args: unknown) => {
    calls.push([cmd, args]);
    return new Promise<void>((resolve) => finish.push(resolve));
  },
}));

import { guardUnsavedChanges, reportQuitRisk } from "../../src/client/hooks/quit-risk.svelte.js";
import {
  setCopiesPending,
  trackUnsentChanges,
} from "../../src/client/hooks/unsent-changes.svelte.js";
import { withBrowser } from "../../src/shared/origins.js";

const none = { unsent: false, saving: false, drafts: false };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  calls.length = 0;
  finish = [];
  tauri.present = true;
});
afterEach(async () => {
  for (const done of finish) done();
  await settle();
});

describe("reportQuitRisk", () => {
  it("sends one report at a time, so the last one said is the last one heard", async () => {
    reportQuitRisk({ ...none, unsent: true });
    reportQuitRisk(none);
    await settle();
    expect(calls).toEqual([["set_quit_risk", { risk: { ...none, unsent: true } }]]);
    finish[0]();
    await settle();
    expect(calls[1]).toEqual(["set_quit_risk", { risk: none }]);
  });

  it("does nothing in a browser, where the page is asked itself", async () => {
    tauri.present = false;
    reportQuitRisk({ ...none, drafts: true });
    await settle();
    expect(calls).toEqual([]);
  });
});

describe("guardUnsavedChanges", () => {
  let drafts = $state(false);
  let stop = () => {};
  const last = async () => {
    flushSync();
    for (const done of finish.splice(0)) done();
    await settle();
    for (const done of finish.splice(0)) done();
    return calls.at(-1);
  };
  const report = (risk: object) => ["set_quit_risk", { risk: { ...none, ...risk } }];
  const closingAsks = () => {
    const closing = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(closing);
    return closing.defaultPrevented;
  };

  beforeEach(() => {
    drafts = false;
    stop = $effect.root(() => guardUnsavedChanges(() => drafts));
  });
  afterEach(() => stop());

  it("reports at the start, so a reload clears what the last page said", async () => {
    expect(await last()).toEqual(report({}));
    expect(closingAsks()).toBe(false);
  });

  it("reports text typed after the server is gone, once", async () => {
    await last();
    const ydoc = new Y.Doc();
    const fns = new Map<string, (e: never) => void>();
    trackUnsentChanges(ydoc, { on: (event: string, fn: (e: never) => void) => fns.set(event, fn) });
    const type = () =>
      withBrowser(ydoc, () =>
        ydoc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]),
      );
    type();
    await last();
    expect(calls).toHaveLength(1);
    fns.get("status")?.({ status: "disconnected" } as never);
    expect(await last()).toEqual(report({ unsent: true }));
    expect(closingAsks()).toBe(true);
    type();
    await last();
    expect(calls).toHaveLength(2);
    fns.get("unsyncedChanges")?.({ number: 0 } as never);
    expect(await last()).toEqual(report({}));
    ydoc.destroy();
  });

  it("reports copies on their way back, and as unsent once the server is gone again", async () => {
    setCopiesPending(true);
    expect(await last()).toEqual(report({ saving: true }));
    const ydoc = new Y.Doc();
    const fns = new Map<string, (e: never) => void>();
    trackUnsentChanges(ydoc, { on: (event: string, fn: (e: never) => void) => fns.set(event, fn) });
    fns.get("status")?.({ status: "disconnected" } as never);
    expect(await last()).toEqual(report({ unsent: true, saving: true }));
    ydoc.destroy();
    setCopiesPending(false);
    expect(await last()).toEqual(report({}));
  });

  it("reports raw Markdown not applied yet", async () => {
    await last();
    drafts = true;
    expect(await last()).toEqual(report({ drafts: true }));
    expect(closingAsks()).toBe(true);
  });
});
