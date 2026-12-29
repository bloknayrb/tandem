/**
 * Source pins for the top banner stack, `shell/BannerStack.svelte` (tech-debt
 * step D3.10).
 *
 * The component is markup only, and its mistakes typecheck: two banners'
 * `dismiss` handlers have the same type, a `visible` prop turned into an
 * `{#if}` still renders (and silently stops announcing, #1118 and #1431), and
 * a banner placed after the wrapper is invisible to the measurement that
 * keeps the formatting bar clear of it. So the whole markup is compared with
 * one literal, and App's side with another. `app-mount.svelte.test.ts` holds
 * what the mounted window shows: the four live regions inside the stack, and
 * the stack right after the title bar.
 */
import { describe, expect, it } from "vitest";
import { readAppSource, readBannerStackSource } from "../helpers/app-source";

const APP = readAppSource();
const STACK = readBannerStackSource();
const flat = (t: string) => t.replace(/\s+/g, " ").trim();
const MARKUP = flat(
  STACK.slice(STACK.indexOf("</script>") + "</script>".length, STACK.indexOf("<style>")),
);
const STYLE = flat(
  STACK.slice(STACK.indexOf("<style>") + "<style>".length, STACK.indexOf("</style>")),
);

describe("BannerStack holds every top-of-shell banner inside the measured element", () => {
  it("the whole markup", () => {
    expect(STACK.indexOf("<style>")).toBeGreaterThan(STACK.indexOf("</script>"));
    // Nothing before the script or after the style block: Svelte renders
    // markup there too, outside the measured wrapper.
    expect(STACK.trimStart().startsWith("<script")).toBe(true);
    expect(STACK.slice(STACK.indexOf("</style>") + "</style>".length).trim()).toBe("");
    expect(MARKUP).toBe(
      [
        '<div class="banner-stack" data-testid="banner-stack" use:bannerStackHeight>',
        "{#if yjsSync.serverRestarted}",
        '<div style="padding: var(--tandem-space-2) var(--tandem-space-4); background: var(--tandem-warning-bg); border-bottom: 1px solid var(--tandem-warning-border); font-size: 13px; color: var(--tandem-warning-fg-strong); text-align: center;" >',
        "Server restarted — refreshing documents",
        "</div>",
        "{/if}",
        "<PendingUpdateBanner",
        "visible={pendingUpdateBanner.showBanner}",
        "onCheck={pendingUpdateBanner.check}",
        "onDismiss={pendingUpdateBanner.dismiss}",
        "/>",
        "<UpdaterBanner",
        "visible={isTauriRuntime() && updaterBanner.showBanner}",
        "version={updaterBanner.availableVersion}",
        "installing={updaterBanner.installing}",
        "onInstall={() => { updaterBanner.install(); }}",
        "onDismiss={updaterBanner.dismiss}",
        "/>",
        "<ConnectionBanner",
        "visible={connectionBanner.showBanner}",
        "onDismiss={connectionBanner.dismiss}",
        "onRetry={() => { yjsSync.reconnect(); }}",
        "/>",
        "<LicenseBanner onRemindersOff={onTrialRemindersOff} />",
        "{#if tutorial.tutorialActive && !wizardLifecycle.show && !wizardLifecycle.modelPickerOpen}",
        "<OnboardingTutorial",
        "reviewed={tutorial.reviewed}",
        "asked={tutorial.asked}",
        "edited={tutorial.edited}",
        "allDone={tutorial.allDone}",
        "onDismiss={tutorial.dismissTutorial}",
        "/>",
        "{/if}",
        "</div>",
      ].join(" "),
    );
  });

  it("the wrapper's one rule adds no box of its own (index.html's clearance contract)", () => {
    expect(STYLE).toBe(".banner-stack { flex-shrink: 0; }");
  });

  it("holds no state and runs no effect, and never copies a store's members", () => {
    expect(STACK).not.toMatch(/\$state\b|\$derived\b|\$effect\b|\$bindable\b/);
    for (const store of [
      "yjsSync",
      "pendingUpdateBanner",
      "updaterBanner",
      "connectionBanner",
      "tutorial",
      "wizardLifecycle",
    ]) {
      expect(STACK, store).not.toMatch(new RegExp(`\\}\\s*=\\s*${store}\\b`));
    }
  });
});

describe("App mounts the banner stack once, first in the shell", () => {
  it("hands it each store under its own name", () => {
    expect(APP.match(/<BannerStack\b/g)).toHaveLength(1);
    const from = APP.indexOf("<BannerStack");
    expect(flat(APP.slice(from, APP.indexOf("/>", from) + 2))).toBe(
      '<BannerStack {yjsSync} {pendingUpdateBanner} {updaterBanner} {connectionBanner} {tutorial} {wizardLifecycle} onTrialRemindersOff={(saved) => notifications.push(trialReminderOffNotice(saved), { label: "Open", onClick: openLicenseSettings, stay: true })} />',
    );
  });

  it("in the app shell's own branch, before the toolbar and everything else in it", () => {
    const markup = APP.slice(APP.indexOf("</script>"));
    const at = markup.indexOf("<BannerStack");
    // Directly after the shell's `{:else}`: nothing is mounted between.
    expect(flat(markup.slice(0, at)).endsWith("{:else}")).toBe(true);
    const blocks = markup.slice(0, at).match(/\{[#:/][^}]*\}/g);
    expect(blocks).toEqual(["{#if !yjsSync.ready}", "{:else}"]);
    // And the toolbar directly after it: a sibling between the two would be in
    // flow above the document but outside the measured element.
    expect(
      markup
        .slice(markup.indexOf("/>", at) + 2)
        .trimStart()
        .startsWith("<Toolbar"),
    ).toBe(true);
  });

  it("no longer mounts a banner or measures the stack itself", () => {
    for (const gone of [
      "<PendingUpdateBanner",
      "<UpdaterBanner",
      "<ConnectionBanner",
      "<LicenseBanner",
      "<OnboardingTutorial",
      "use:bannerStackHeight",
      ".banner-stack",
    ]) {
      expect(APP, gone).not.toContain(gone);
    }
  });
});
