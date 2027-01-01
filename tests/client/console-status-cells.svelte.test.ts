// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import type { Editor } from "@tiptap/core";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock(import("../../src/client/tauri/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  isTauriRuntime: () => true,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setZoom: async () => {} }),
}));

import CollaborationControls from "../../src/client/shell/CollaborationControls.svelte";
import StatusBar from "../../src/client/status/StatusBar.svelte";
import { startWebViewZoom } from "../../src/client/zoom/webview-zoom.svelte.js";
import { ZOOM_STORAGE_KEY } from "../../src/shared/constants.js";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

/**
 * Every item in the status bar carries `console-cell`, which is what draws it
 * as a block in the Console theme. One without it keeps the other themes' pill:
 * "Review Only" and "Edit a copy" shipped like that.
 */

/** A row's own words: the pill's menu is an ordinary menu, and a failed edit is a sentence. */
const NOT_ITEMS = '[role="menu"], .failure';

let stopZoom = () => {};
beforeEach(() => {
  installLocalStorageStub();
  localStorage.setItem(ZOOM_STORAGE_KEY, "1.25");
  stopZoom = startWebViewZoom(() => false);
});
afterEach(() => {
  cleanup();
  stopZoom();
});

const editor = {
  state: {
    doc: { textContent: "two words", content: { size: 9 }, textBetween: () => "two words" },
  },
  on() {},
  off() {},
} as unknown as Editor;

const drift = {
  label: "Claude in reports",
  title: "t",
  ariaLabel: "a",
  explanation: "e",
  actionLabel: "Restart",
};

const everything = {
  connected: true,
  connectionStatus: "connected" as const,
  reconnectAttempts: 0,
  disconnectedSince: null,
  claudeStatus: "reading",
  claudeActive: true,
  aiLiveIndicator: "connected" as const,
  aiState: "ready" as const,
  aiLauncherAttached: false,
  aiLocalChat: null,
  aiLauncherRestarting: false,
  aiLauncherStarting: false,
  aiLauncherActionsUnchecked: null,
  aiLauncherStandby: null,
  aiLauncherStandbyRecent: false,
  aiSessionCount: 2,
  aiNotice: null,
  soloMode: false,
  aiLauncherFailure: "restart" as const,
  claudeWorkingTool: "tandem_edit",
  readOnlyDoc: { id: "a", editable: "copy" as const },
  cwdDriftView: drift,
  heldCount: 2,
  saving: true,
  editor,
  onStartClaude() {},
  onRetryClaude() {},
  onOpenClaudeSettings() {},
  onOpenLicenseSettings() {},
};

function bareWords(root: Element): string[] {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const bare: string[] = [];
  while (walk.nextNode()) {
    const words = walk.currentNode.textContent?.trim();
    const at = walk.currentNode.parentElement;
    if (words && at && !at.closest(`.console-cell, ${NOT_ITEMS}`)) bare.push(words);
  }
  return bare;
}

it("draws every item in the bar as a Console block", async () => {
  // biome-ignore lint/suspicious/noExplicitAny: `rerender` and the fixture's readonly literals
  const { container, getByTestId, rerender } = render(StatusBar, { props: everything as any });
  await tick();
  const seen = new Set<string>();
  const look = () => {
    expect(bareWords(container)).toEqual([]);
    for (const el of container.querySelectorAll("[data-testid]"))
      seen.add(`${el.getAttribute("data-testid")}`);
    seen.add(
      `the AI item as a ${container.querySelector('[data-testid="status-ai-indicator"]')?.tagName}`,
    );
  };

  look();
  await fireEvent.click(getByTestId("cwd-drift-pill"));
  look();
  await rerender({
    ...everything,
    saving: false,
    lastSaveOk: true,
    aiState: "unconfigured",
    aiLiveIndicator: null,
    aiChip: "connect",
    // biome-ignore lint/suspicious/noExplicitAny: as above
  } as any);
  await tick();
  look();

  // Or an item that no state here shows would pass unseen.
  const source = ["StatusBar", "ReviewOnly", "CwdDriftPill", "ViewStatus", "../zoom/ZoomStatus"]
    .map((name) => readFileSync(path.resolve(`src/client/status/${name}.svelte`), "utf8"))
    .join("\n");
  const written = [...source.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]);
  expect(written.length).toBeGreaterThan(15);
  expect(written.filter((id) => !seen.has(id))).toEqual([]);
  expect(seen).toContain("the AI item as a DIV");
  expect(seen).toContain("the AI item as a BUTTON");
});

it("draws the local model's name in the bar as a Console block", () => {
  const { getByTestId } = render(CollaborationControls, {
    props: { footer: true, defaultModelLabel: "Gemma", onOpenModelsSettings() {} },
  });
  expect(getByTestId("titlebar-default-model").classList).toContain("console-cell");
});
