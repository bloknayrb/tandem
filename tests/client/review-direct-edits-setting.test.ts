// @vitest-environment happy-dom
/**
 * "Review the AI's direct edits" in Settings, against a real control-room
 * document: the room holds the only copy, so an untouched switch must never
 * overwrite it, and a change must reach it as the user's own write.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import SettingsCollaborationTab from "../../src/client/components/settings-tabs/SettingsCollaborationTab.svelte";
import { loadSettings } from "../../src/client/hooks/useTandemSettings";
import { Y_MAP_REVIEW_DIRECT_EDITS, Y_MAP_USER_AWARENESS } from "../../src/shared/constants";
import { BROWSER_ORIGIN } from "../../src/shared/origins";
import TandemModeHarness from "./fixtures/TandemModeHarness.svelte";

afterEach(cleanup);

const SETTINGS_PROPS = {
  open: true,
  settings: loadSettings(),
  onUpdate: vi.fn(),
  connected: true,
  reconnectAttempts: 0,
  readOnly: false,
  notify: vi.fn(),
};

const setting = (doc: Y.Doc) => doc.getMap(Y_MAP_USER_AWARENESS).get(Y_MAP_REVIEW_DIRECT_EDITS);
const toggle = () =>
  screen.getByTestId("settings-review-direct-edits").querySelector("input") as HTMLInputElement;

async function mount(doc: Y.Doc, synced = true) {
  render(SettingsCollaborationTab, { props: SETTINGS_PROPS });
  const room = render(TandemModeHarness, { props: { doc, synced } });
  await tick();
  return room;
}

describe("the review setting", () => {
  it("stays off limits, and writes nothing, until the room has arrived", async () => {
    const doc = new Y.Doc();
    const room = await mount(doc, false);
    expect(toggle().disabled).toBe(true);
    expect(setting(doc)).toBeUndefined();

    await room.rerender({ doc, synced: true });
    expect(toggle().disabled).toBe(false);
    expect(toggle().checked).toBe(false);
    expect(setting(doc)).toBeUndefined();
  });

  it("is off limits while Tandem's server can't be reached", async () => {
    render(SettingsCollaborationTab, { props: { ...SETTINGS_PROPS, connected: false } });
    render(TandemModeHarness, { props: { doc: new Y.Doc(), synced: true } });
    await tick();
    expect(toggle().disabled).toBe(true);
  });

  it("writes the user's choice to the room as a browser write", async () => {
    const doc = new Y.Doc();
    await mount(doc);
    const origins: unknown[] = [];
    doc.getMap(Y_MAP_USER_AWARENESS).observe((_event, tr) => origins.push(tr.origin));
    await fireEvent.click(toggle());
    expect(setting(doc)).toBe(true);
    expect(origins).toEqual([BROWSER_ORIGIN]);
    await fireEvent.click(toggle());
    expect(setting(doc)).toBe(false);
  });

  it.each([
    [true, true],
    [false, false],
    ["true", false],
    [1, false],
  ])("shows a stored %j as %s, like the server", async (stored, shown) => {
    const doc = new Y.Doc();
    await mount(doc);
    const other = new Y.Doc();
    other.getMap(Y_MAP_USER_AWARENESS).set(Y_MAP_REVIEW_DIRECT_EDITS, stored);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    await tick();
    expect(toggle().checked).toBe(shown);
  });
});
