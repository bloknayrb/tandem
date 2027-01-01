// @vitest-environment happy-dom

/**
 * #1431 — the live regions that never announced.
 *
 * **The mechanism, once.** A screen reader speaks a *mutation* to a region that
 * was already in the accessibility tree. A region inserted together with its
 * text is commonly read out by nothing at all. Every site fixed here carried
 * `role="status"` / `aria-live="polite"` on the very node its `{#if}` created.
 *
 * **What that means for these tests.** An assertion that the attribute is
 * present proves nothing — it was present before this PR too, on all thirteen
 * sites, while none of them announced. This sweep found seven existing tests
 * that passed identically with the thing they pinned deleted. So every case
 * below asserts the *pair*:
 *
 *   1. the region exists and is EMPTY before its content exists, and
 *   2. after the state flips, the text is inside the SAME DOM NODE
 *      (`toBe`, not `toBeTruthy`) — i.e. a mutation, not an insertion.
 *
 * Neither half alone is load-bearing. (1) alone passes against a change that
 * only moved the attribute; (2) alone passes against today's broken shape,
 * where the node is created with its text. A third assertion — that the visible
 * node is no longer a live region — is only meaningful stated together with
 * (1), since on its own it would pass against deleting the region outright.
 *
 * **What these tests do NOT prove.** No screen reader exists in this
 * environment, and neither happy-dom nor axe can observe speech — there is no
 * axe rule at any tag set that detects a live region inserted with its content.
 * These pin the structural precondition, which is necessary, is exactly what
 * was false, and is the most any automated check here can reach.
 */

import { cleanup, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import ConnectionBanner from "../../src/client/components/ConnectionBanner.svelte";
import ExternalConflictBanner from "../../src/client/components/ExternalConflictBanner.svelte";
import LicenseBanner from "../../src/client/components/LicenseBanner.svelte";
import UpdaterBanner from "../../src/client/components/UpdaterBanner.svelte";
import WakeStallBanner from "../../src/client/components/WakeStallBanner.svelte";
import SourceView from "../../src/client/editor/SourceView.svelte";
import { licenseStore } from "../../src/client/hooks/useLicense.svelte";
import type { LicenseStatusResponse } from "../../src/client/utils/license-ui";
import {
  TANDEM_SUPPORT_EMAIL,
  Y_MAP_ANNOTATIONS,
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
} from "../../src/shared/constants.js";
import type { ExternalConflictState } from "../../src/shared/types.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function q(root: ParentNode, testid: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-testid='${testid}']`);
}

/**
 * Half 1 of the pair: the region is in the tree, is a `status` region, and has
 * nothing to say yet. Returns the node so the caller can pin identity.
 */
function mountedEmpty(root: ParentNode, testid: string): HTMLElement {
  const region = q(root, testid);
  expect(region, `no live region '${testid}' — it must exist BEFORE its text`).toBeTruthy();
  expect(region?.getAttribute("role")).toBe("status");
  expect(region?.getAttribute("aria-live")).toBe("polite");
  expect(region?.textContent?.trim()).toBe("");
  return region as HTMLElement;
}

/** Half 3: the visible node must no longer own live semantics of its own. */
function notALiveRegion(node: HTMLElement | null): void {
  expect(node).toBeTruthy();
  expect(node?.getAttribute("role")).toBeNull();
  expect(node?.getAttribute("aria-live")).toBeNull();
}

// ─────────────────────────────────────────────────────────────────────────────
// Shape 1 — persistent host wrapping the `{#if}`
// ─────────────────────────────────────────────────────────────────────────────

describe("ConnectionBanner live region", () => {
  const props = (visible: boolean) => ({ visible, onDismiss: vi.fn(), onRetry: vi.fn() });

  it("mounts the region before the disconnect message, then fills that same node", async () => {
    const { container, rerender } = render(ConnectionBanner, { props: props(false) });
    const before = mountedEmpty(container, "connection-banner-live");
    expect(q(container, "connection-banner")).toBeNull();

    await rerender(props(true));

    expect(q(container, "connection-banner-live")).toBe(before);
    expect(before.textContent).toContain("We've lost the connection");
    notALiveRegion(q(container, "connection-banner"));
  });

  it("empties without being torn down when the banner is dismissed", async () => {
    const { container, rerender } = render(ConnectionBanner, { props: props(true) });
    const region = q(container, "connection-banner-live");
    await rerender(props(false));
    expect(q(container, "connection-banner-live")).toBe(region);
    expect(region?.textContent?.trim()).toBe("");
  });
});

describe("UpdaterBanner live region", () => {
  const props = (visible: boolean, version: string | null) => ({
    visible,
    update: version === null ? null : { kind: "install" as const, version },
    installing: false,
    onInstall: vi.fn(),
    onDismiss: vi.fn(),
  });

  it("mounts the region before the update message, then fills that same node", async () => {
    const { container, rerender } = render(UpdaterBanner, { props: props(false, null) });
    const before = mountedEmpty(container, "updater-banner-live");
    expect(q(container, "updater-banner")).toBeNull();

    await rerender(props(true, "9.9.9"));

    expect(q(container, "updater-banner-live")).toBe(before);
    expect(before.textContent).toContain("9.9.9");
    notALiveRegion(q(container, "updater-banner"));
  });

  it("gives the command instead of an install button when a package manager updates", async () => {
    const command = "sudo apt update && sudo apt install --only-upgrade tandem";
    const byHand = (command: string | null) => ({
      ...props(true, null),
      update: { kind: "byHand" as const, version: "9.9.9", command },
    });
    const { container, rerender } = render(UpdaterBanner, { props: byHand(command) });
    expect(q(container, "updater-banner-command")?.textContent).toBe(command);
    expect(q(container, "updater-banner-download")?.getAttribute("href")).toContain("tandem.ink");
    expect(q(container, "updater-banner-install")).toBeNull();
    await rerender(byHand(null));
    expect(q(container, "updater-banner-command")).toBeNull();
    expect(q(container, "updater-banner")?.textContent).toContain("package manager");
  });

  it("only offers the restart once a package manager has updated Tandem", () => {
    const { container } = render(UpdaterBanner, {
      props: { ...props(true, null), update: { kind: "replaced" } },
    });
    expect(q(container, "updater-banner")?.textContent).toContain("Tandem was updated.");
    expect(q(container, "updater-banner-install")?.textContent?.trim()).toBe("Restart now");
  });

  it("tracks a second version without replacing the region", async () => {
    // Pure markup today, so this is trivially true — it exists so that
    // reintroducing any effect-based or one-shot writer goes red.
    const { container, rerender } = render(UpdaterBanner, { props: props(true, "1.0.0") });
    const region = q(container, "updater-banner-live");
    await rerender(props(true, "2.0.0"));
    expect(q(container, "updater-banner-live")).toBe(region);
    expect(region?.textContent).toContain("2.0.0");
  });
});

describe("LicenseBanner live region", () => {
  const trial = (daysRemaining: number): LicenseStatusResponse => ({
    gateActive: true,
    status: "trial",
    trial: { daysRemaining },
    updateWindowCurrent: true,
  });
  const dark: LicenseStatusResponse = {
    gateActive: false,
    status: "licensed",
    updateWindowCurrent: true,
  };

  // Module-level singleton (#737): reset it so neither ordering nor another
  // file inherits a trial.
  beforeEach(() => licenseStore.set(dark));
  afterEach(() => licenseStore.set(dark));

  it("mounts the region before the trial countdown, then fills that same node", async () => {
    const { container } = render(LicenseBanner, { props: { onRemindersOff: () => {} } });
    const before = mountedEmpty(container, "license-banner-live");
    expect(q(container, "license-trial-banner")).toBeNull();

    licenseStore.set(trial(5));
    await tick();

    expect(q(container, "license-banner-live")).toBe(before);
    expect(before.textContent).toContain("left in your free trial of the AI features");
    notALiveRegion(q(container, "license-trial-banner"));
  });

  // #1521: the trial gates the AI, not editing, so the banner says so.
  it("offers a license to keep the AI, not to keep editing", async () => {
    licenseStore.set(trial(5));
    const { container } = render(LicenseBanner, { props: { onRemindersOff: () => {} } });
    await tick();
    const text = q(container, "license-trial-banner")?.textContent ?? "";
    expect(text).toContain("The editor is always free.");
    expect(text).toContain("to keep the AI,");
    expect(text).not.toContain("keep editing");
    // A literal, not TANDEM_PURCHASE_URL: the link must open the checkout, and
    // comparing against the constant would pass if it went back to the home page.
    expect(q(container, "license-trial-buy")?.getAttribute("href")).toBe("https://tandem.ink/buy");
  });

  // The README promises beta testers who sent feedback a free license; the
  // banner must tell them to ask rather than buy.
  it("tells a beta tester to email for a free license", async () => {
    licenseStore.set(trial(5));
    const { container } = render(LicenseBanner, { props: { onRemindersOff: () => {} } });
    await tick();
    const text = q(container, "license-trial-banner")?.textContent ?? "";
    expect(text).toContain("Sent beta feedback?");
    expect(text).toContain("for a free one");
    const link = q(container, "license-trial-beta");
    expect(link?.getAttribute("href")).toBe(`mailto:${TANDEM_SUPPORT_EMAIL}`);
  });

  // A trial user can hold a licence file that fails to verify; they most likely
  // paid, so no purchase link (ADR-040 decision 8).
  it("a trial with an unverifiable licence shows no buy link", async () => {
    licenseStore.set({ ...trial(5), licenseUnverifiable: "BAD_SIGNATURE" });
    const { container } = render(LicenseBanner, { props: { onRemindersOff: () => {} } });
    await tick();
    expect(q(container, "license-trial-buy")).toBeNull();
    expect(q(container, "license-trial-beta")).toBeNull();
    expect(q(container, "license-trial-banner")?.textContent).toContain("couldn't be verified");
  });
});

describe("WakeStallBanner live region", () => {
  it("mounts the region before the stall notice, then fills that same node", async () => {
    const { container, rerender } = render(WakeStallBanner, { props: { stalledMs: null } });
    const before = mountedEmpty(container, "wake-stall-live");
    expect(q(container, "wake-stall-banner")).toBeNull();

    await rerender({ stalledMs: 180_000 });

    expect(q(container, "wake-stall-live")).toBe(before);
    expect(before.textContent).toContain("3 minutes");
    notALiveRegion(q(container, "wake-stall-banner"));
  });

  it("follows a growing wait without replacing the region", async () => {
    const { container, rerender } = render(WakeStallBanner, { props: { stalledMs: 120_000 } });
    const region = q(container, "wake-stall-live");
    await rerender({ stalledMs: 300_000 });
    expect(q(container, "wake-stall-live")).toBe(region);
    expect(region?.textContent).toContain("5 minutes");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Shape 2 — permanently-mounted sr-only announcer beside the visible node
// ─────────────────────────────────────────────────────────────────────────────

describe("ExternalConflictBanner live region", () => {
  const props = (ydoc: Y.Doc) => ({
    ydoc,
    documentId: "d1",
    fileName: "notes.md",
    format: "md",
    source: "file",
    readOnly: false,
  });
  const conflict: ExternalConflictState = {
    kind: "external-edit",
    diskChanged: true,
    detectedAt: 1,
  };

  it("mounts the announcer before the conflict, then fills that same node", async () => {
    const ydoc = new Y.Doc();
    const { container } = render(ExternalConflictBanner, { props: props(ydoc) });
    const before = mountedEmpty(container, "external-conflict-live");
    expect(q(container, "external-conflict-banner")).toBeNull();

    ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_EXTERNAL_CONFLICT, conflict);
    await tick();

    expect(q(container, "external-conflict-live")).toBe(before);
    expect(before.textContent).toContain("notes.md");
    notALiveRegion(q(container, "external-conflict-banner"));
  });

  it("hides the duplicated visible message but never the controls", async () => {
    const ydoc = new Y.Doc();
    ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_EXTERNAL_CONFLICT, conflict);
    const { container } = render(ExternalConflictBanner, { props: props(ydoc) });
    await tick();

    const message = container.querySelector<HTMLElement>(".tandem-banner__message");
    expect(message?.getAttribute("aria-hidden")).toBe("true");
    expect(q(container, "external-conflict-live")?.getAttribute("aria-hidden")).toBeNull();

    // `aria-hidden` on the banner div would take these out of the a11y tree.
    for (const id of ["external-conflict-keep-btn", "external-conflict-reload-btn"]) {
      const btn = q(container, id);
      expect(btn, id).toBeTruthy();
      expect(btn?.closest("[aria-hidden='true']"), `${id} is inside an aria-hidden subtree`).toBe(
        null,
      );
    }
  });
});

describe("SourceView live region", () => {
  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  const props = (ydoc: Y.Doc) => ({
    documentId: "src-1",
    ydoc,
    provider: { unsyncedChanges: 0, on: vi.fn(), off: vi.fn() },
    onMerged: vi.fn(),
    onDraftChange: vi.fn(),
    onSave: vi.fn(async () => true),
    onCommandsChange: vi.fn(),
    onExit: vi.fn(),
  });

  it("mounts the announcer before the annotation warning, then fills that same node", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ markdown: "# Source\n" })),
    );
    const ydoc = new Y.Doc();
    const { container } = render(SourceView, { props: props(ydoc) });
    const before = mountedEmpty(container, "source-view-live");
    expect(q(container, "source-view-annotation-warning")).toBeNull();

    ydoc.getMap(Y_MAP_ANNOTATIONS).set("a1", { id: "a1" });
    await waitFor(() => {
      expect(q(container, "source-view-annotation-warning")).toBeTruthy();
    });

    expect(q(container, "source-view-live")).toBe(before);
    expect(before.textContent).toContain("1 annotation");
    // The visible strip holds no controls, so it is safe to hide — and must be,
    // or the sentence is in the a11y tree twice.
    const strip = q(container, "source-view-annotation-warning");
    notALiveRegion(strip);
    expect(strip?.getAttribute("aria-hidden")).toBe("true");
  });

  it("follows a second annotation without replacing the announcer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ markdown: "# Source\n" })),
    );
    const ydoc = new Y.Doc();
    ydoc.getMap(Y_MAP_ANNOTATIONS).set("a1", { id: "a1" });
    const { container } = render(SourceView, { props: props(ydoc) });
    await tick();
    const region = q(container, "source-view-live");

    ydoc.getMap(Y_MAP_ANNOTATIONS).set("a2", { id: "a2" });
    await waitFor(() => {
      expect(q(container, "source-view-live")?.textContent).toContain("2 annotations");
    });
    expect(q(container, "source-view-live")).toBe(region);
  });
});
