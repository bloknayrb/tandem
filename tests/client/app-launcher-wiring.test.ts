/**
 * Source pins for the launcher wiring (#2195) — the facts no type and no
 * mounted test can catch:
 *
 *   1. The chat panel is mounted through `PanelSlot`, whose loose
 *      `[key: string]: any` union arm accepts a mount that forgets ChatPanel's
 *      required props. The Start / Turn off control would then never render,
 *      and nothing would say so.
 *   2. The no-agent send toast is built in `hooks/useAddressedAiNotice.svelte.ts`
 *      (unit-tested in `addressed-ai-notice-effect.svelte.test.ts`). Its
 *      action must go through `ctaHandler` (the controls' `aiCtaHandler`): a
 *      binary `action === "restart" ? … : …` sends the `start` CTA to the
 *      integration wizard (#1268's bug class).
 *
 * The controls themselves (the handlers, the Start / Turn off control, the
 * resume row, the dispatcher) live in `hooks/useClaudeControls.svelte.ts` since
 * tech-debt step D3.8, unit-tested in `claude-controls.svelte.test.ts`. The
 * pins here read both halves: what the factory holds, and what App.svelte
 * hands it and takes from it.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  chatMount as chatMountIn,
  readAppSource,
  readDialogsSource,
  stripAppComments,
} from "../helpers/app-source";

// Comment-stripped (#2433 M2), so a commented-out copy of a mount or a call
// cannot satisfy a pin; the strip's limits are in `app-source.ts`.
const APP = readAppSource();
/** The setup wizard's lifecycle moved out of App.svelte (tech-debt D3 step 6). */
const WIZARD = stripAppComments(
  readFileSync(join(process.cwd(), "src/client/hooks/useWizardLifecycle.svelte.ts"), "utf-8"),
);
/** The send-time toast's handler (tech-debt step D3.5), comment-stripped too. */
const NOTICE = stripAppComments(
  readFileSync(
    join(process.cwd(), "src", "client", "hooks", "useAddressedAiNotice.svelte.ts"),
    "utf-8",
  ),
);

/** Tandem's Claude's controls (tech-debt D3 step 8), comment-stripped too. */
const CONTROLS = stripAppComments(
  readFileSync(join(process.cwd(), "src/client/hooks/useClaudeControls.svelte.ts"), "utf-8"),
);

/** The dialogs App.svelte mounts through one child (tech-debt D3 step 9),
 * comment-stripped too. */
const DIALOGS = readDialogsSource();

/** A slice of `src` from one marker to the next. Both markers must be found: a
 * missing end marker would make the slice run on and the pins pass on code
 * elsewhere. */
function sliceOf(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  expect(start, startMarker).toBeGreaterThan(-1);
  const end = src.indexOf(endMarker, start);
  expect(end, startMarker).toBeGreaterThan(start);
  return src.slice(start, end);
}
/** A function body in a hook factory, to the next `}` at the factory's indent. */
function factoryFn(src: string, name: string): string {
  return sliceOf(src, `  function ${name}(`, "\n  }\n");
}
const controlsSlice = (startMarker: string, endMarker: string) =>
  sliceOf(CONTROLS, startMarker, endMarker);
const controlsFn = (name: string) => factoryFn(CONTROLS, name);

function chatMount(): string {
  return chatMountIn(APP);
}

describe("App launcher wiring (#2195)", () => {
  it("the chat panel mount passes the Start / Turn off control and both handlers", () => {
    const mount = chatMount();
    expect(mount).toMatch(/tandemClaudeControl=\{claudeControls\.startStopControl\}/);
    expect(mount).toMatch(/onStartClaude=\{claudeControls\.startClaude\}/);
    expect(mount).toMatch(/onTurnOffClaude=\{claudeControls\.turnOffClaude\}/);
  });

  it("the no-agent toast routes through ctaHandler, never a binary ternary", () => {
    expect(NOTICE).toMatch(/onClick: deps\.aiCtaHandler\(AI_CTA\[cta\]\.action\)/);
    expect(APP).toMatch(
      /createAddressedAiNotice\(\{[^}]*\n  aiCtaHandler: claudeControls\.aiCtaHandler,\n\}\);/,
    );
    expect(APP).not.toMatch(/\.action === "restart" \?/);
    expect(NOTICE).not.toMatch(/\.action === "restart" \?/);
    expect(CONTROLS).not.toMatch(/\.action === "restart" \?/);
    expect(DIALOGS).not.toMatch(/\.action === "restart" \?/);
  });

  it("the chat panel's Start is hidden while the licence refuses the AI (#1521)", () => {
    const ctl = controlsSlice("const tandemClaudeControl = $derived", "\n  );\n");
    expect(ctl).toMatch(/aiReadiness\.aiNotice === null &&/);
    expect(CONTROLS).toMatch(/get startStopControl\(\) \{\s*return tandemClaudeControl;/);
  });

  it("the ctaHandler wiring maps start to the Start control", () => {
    expect(controlsFn("aiCtaHandler")).toMatch(/start: startClaude,/);
  });

  // #2727, #2339: `onCarryOnClaude` sends a conversation to another account, so
  // it must reach that action and no other, and only from its own button.
  it("wires what Claude Code itself stopped to its own actions", () => {
    const body = controlsFn;
    expect(body("aiCtaHandler")).toMatch(/retry: retryClaude,/);
    expect(body("aiCtaHandler")).not.toMatch(/carryOn/);
    expect(body("carryOnClaude")).toMatch(/carryOnAfterAccountSwitch\(\);/);
    expect(body("retryClaude")).toMatch(/retryTandemClaude\(\);/);
    expect(APP).toMatch(/onCarryOnClaude=\{claudeControls\.carryOnClaude\}/);
    expect(APP).toMatch(/aiLauncherActionsUnchecked=\{aiReadiness\.launcherActionsUnchecked\}/);
  });
});

describe("App builds Tandem's Claude's controls once and reads them live", () => {
  it("hands createClaudeControls each input", () => {
    const from = APP.indexOf("const claudeControls = createClaudeControls({");
    expect(from).toBeGreaterThan(-1);
    const to = APP.indexOf("\n});", from);
    expect(to).toBeGreaterThan(from);
    expect(APP.slice(from, to + 4)).toBe(
      [
        "const claudeControls = createClaudeControls({",
        "  aiReadiness,",
        "  cwdDriftNudge,",
        "  acp,",
        "  chatMessages: () => chatState.messages,",
        "  localPeriodNow: () => chatAnswererView.localPeriodNow,",
        "  ownerTakeBackText: () => ownerTakeBackText,",
        "  openSection,",
        "  openLicenseSettings,",
        "});",
      ].join("\n"),
    );
    // Created once, and never destructured (a destructured getter is a dead copy).
    expect(APP.match(/createClaudeControls\(/g)).toHaveLength(1);
    expect(APP).not.toMatch(/\}\s*=\s*claudeControls\b/);
    expect(APP).not.toMatch(/\}\s*=\s*claudeControls\.resume\b/);
    // AppDialogs.svelte is handed the object whole and must read it live too.
    expect(DIALOGS).not.toMatch(/\}\s*=\s*claudeControls\b/);
  });

  it("the factory hands out each control under its own name", () => {
    const block = `${controlsSlice("\n  return {\n", "\n  };\n")}\n`;
    for (const member of [
      "dismissLauncherFailure",
      "connectAi",
      "refreshAiReadinessAfterLauncherAction",
      "restartClaude",
      "startFreshClaude",
      "retryClaude",
      "carryOnClaude",
      "openClaudeSettings",
      "startClaude",
      "turnOffClaude",
      "onGreetingAction",
      "onResumeRemedy",
      "aiCtaHandler",
    ]) {
      expect(block, member).toContain(`\n    ${member},\n`);
    }
    expect(block).toMatch(/get launcherFailureShown\(\) \{\s*return launcherFailureShown;/);
    expect(block).toMatch(/get paletteDetails\(\) \{\s*return paletteDetails;/);
    expect(block).toMatch(/get greetingAction\(\) \{\s*return greetingAction;/);
  });

  it("every other surface takes its handler from the controls", () => {
    /** One mount's opening tag: both markers found, so the slice cannot run on. */
    const mountOf = (tag: string): string => {
      expect(APP.split(`<${tag}\n`), tag).toHaveLength(2);
      return sliceOf(APP, `<${tag}\n`, "/>");
    };
    const statusBar = mountOf("StatusBar");
    for (const line of [
      "aiLauncherFailureDismissed={claudeControls.launcherFailureShown === null}",
      "onDismissLauncherFailure={claudeControls.dismissLauncherFailure}",
      "onConnectAi={claudeControls.connectAi}",
      "onRestartClaude={claudeControls.restartClaude}",
      "onStartClaude={claudeControls.startClaude}",
      "onRetryClaude={claudeControls.retryClaude}",
      "onOpenClaudeSettings={claudeControls.openClaudeSettings}",
    ]) {
      expect(statusBar, line).toContain(`\n        ${line}\n`);
    }
    const emptyState = mountOf("EmptyState");
    for (const line of [
      "onConnectAi={claudeControls.connectAi}",
      "onRestartClaude={claudeControls.restartClaude}",
      "onStartFreshClaude={claudeControls.startFreshClaude}",
      "onCarryOnClaude={claudeControls.carryOnClaude}",
      "onRetryClaude={claudeControls.retryClaude}",
      "onStartClaude={claudeControls.startClaude}",
    ]) {
      expect(emptyState, line).toContain(`\n            ${line}\n`);
    }
    // Each of these names its handler once in App, so one match is the pin.
    for (const line of [
      "onStartTandemClaude={claudeControls.startClaude}",
      "afterLauncherAction: claudeControls.refreshAiReadinessAfterLauncherAction,",
      "connectAi: claudeControls.connectAi,",
      // A callback that calls a control rather than passes it.
      "onEvent: () => claudeControls.connectAi(),",
    ]) {
      expect(APP.split(line), line).toHaveLength(2);
    }
    // The wizard, the palette and the tray are mounted by AppDialogs.svelte.
    for (const line of [
      "onLauncherRemedy={claudeControls.onResumeRemedy}",
      "actionDetails={claudeControls.paletteDetails}",
      'if (action.kind === "review-setup") return claudeControls.connectAi();',
    ]) {
      expect(DIALOGS.split(line), line).toHaveLength(2);
    }
    expect(chatMount()).toMatch(
      /onOwnerLineRemedy=\{\(remedy\) =>\s*remedy === "start"\s*\? claudeControls\.startClaude\(\)/,
    );
  });
});

describe("App resume-row wiring (#2196)", () => {
  it("the chat panel mount passes the resume row and its remedy handler", () => {
    const mount = chatMount();
    expect(mount).toMatch(/tandemClaudeResume=\{claudeControls\.resume\.view\}/);
    expect(mount).toMatch(/onResumeRemedy=\{claudeControls\.onResumeRemedy\}/);
    expect(CONTROLS).toMatch(/\n    resume: chatResumeState,\n/);
  });

  it("a send notes the request BEFORE the addressed-ai dispatch whose toast reads it", () => {
    const send = APP.slice(APP.indexOf("function sendChatMessage("));
    const noted = send.indexOf("claudeControls.resume.noteSent();");
    const dispatched = send.indexOf('"tandem:addressed-ai"');
    expect(noted).toBeGreaterThan(-1);
    expect(dispatched).toBeGreaterThan(noted);
  });

  it("the no-agent toast stands aside for a chat that is starting Claude, and only for chat", () => {
    expect(NOTICE).toMatch(/startingForMessage: viaKey === "chat" && deps\.chatResumePending\(\),/);
    expect(APP).toMatch(/\n  chatResumePending: \(\) => claudeControls\.resume\.pending,\n/);
  });

  it("the chat panel's Start hides beside the resume row, which carries its own remedy", () => {
    const ctl = controlsSlice("const tandemClaudeControl = $derived", "\n  );\n");
    expect(ctl).toMatch(/chatResumeState\.view === null/);
  });

  it("the remedy routes through ctaHandler", () => {
    expect(controlsFn("onResumeRemedy")).toMatch(/aiCtaHandler\(AI_CTA\[remedy\]\.action\)\(\)/);
  });
});

describe("App greeting and done-screen wiring (#2197)", () => {
  it("the chat panel mount passes the greeting note and its handler", () => {
    const mount = chatMount();
    expect(mount).toMatch(/tandemClaudeGreetingLate=\{claudeControls\.greetingAction\}/);
    expect(mount).toMatch(/onGreetingAction=\{claudeControls\.onGreetingAction\}/);
  });

  it("the note's action comes from greetingNoteAction, fed every gate from readiness", () => {
    const body = controlsSlice("const greetingAction = $derived", "}),\n  );");
    expect(body).toMatch(/greetingNoteAction\(\{/);
    for (const field of [
      /greetingLate: aiReadiness\.greetingLate,/,
      /serverUnreachable: aiReadiness\.serverUnreachable,/,
      /aiOff: aiReadiness\.aiNotice !== null,/,
      /stoppedByChoice: aiReadiness\.launcherStandby !== null,/,
      /busy: aiReadiness\.launcherBusy,/,
      /running: aiReadiness\.launcherRunning,/,
      /remedy: aiReadiness\.launcherRemedy,/,
    ]) {
      expect(body).toMatch(field);
    }
    expect(controlsFn("onGreetingAction")).toMatch(
      /if \(action === "relaunch"\) restartClaude\(\);/,
    );
  });

  it("the wizard gets Tandem's Claude's live state for its done screen", () => {
    const tag = sliceOf(DIALOGS, "<IntegrationWizardModal", "/>");
    expect(tag).toMatch(/running: aiReadiness\.launcherRunning,/);
    expect(tag).toMatch(/remedy: aiReadiness\.launcherRemedy,/);
    expect(tag).toMatch(/standby: aiReadiness\.launcherStandby,/);
  });
});

describe("App v1.0 walkthrough wiring (#2198)", () => {
  const fn = (name: string) => factoryFn(WIZARD, name);

  it("auto-open goes through resolveWizardAutoOpen, fed the walkthrough and the session flag", () => {
    const body = sliceOf(WIZARD, "const isAutoOpenFirstRun = $derived(", "}),\n  );");
    expect(body).toMatch(/resolveWizardAutoOpen\(\{/);
    expect(body).toMatch(/walkthrough: deps\.firstRun\.walkthrough,/);
    // Keyed on the server's launch, so a tab open across a restart gets it back
    // (the latch's own rules: `launch-latch.test.ts`).
    expect(body).toMatch(/closedThisSession: wizardClosedLatch\.active,/);
    expect(WIZARD).toMatch(
      /const wizardClosedLatch = createLaunchLatch\(\s*WIZARD_CLOSED_LAUNCH_KEY,\s*\(\) => deps\.firstRun\.launchId,?\s*\);/,
    );
    expect(body).toMatch(/dismissedForVersion,/);
  });

  it("closing the walkthrough ends it for the session only, never for the version", () => {
    const close = fn("closeIntegrationWizard");
    expect(close).toMatch(
      /if \(!deps\.firstRun\.walkthrough\) dismissForVersion\(deps\.firstRun\.serverVersion\);/,
    );
    expect(close).toMatch(/wizardClosedLatch\.mark\(\);/);
    // A successful Apply or Keep may have ended it on the server: re-read.
    expect(close).toMatch(/if \(deps\.firstRun\.walkthrough\) void deps\.firstRun\.refetch\(\);/);
  });

  it("Keep also dismisses the first-run rule, and the wizard gets both walkthrough props", () => {
    expect(fn("onWalkthroughKept")).toMatch(/dismissForVersion\(deps\.firstRun\.serverVersion\)/);
    const props = sliceOf(DIALOGS, "<IntegrationWizardModal", "/>");
    expect(props).toContain("walkthroughVersion={wizardLifecycle.walkthroughVersion}");
    expect(props).toContain("onWalkthroughKept={wizardLifecycle.onWalkthroughKept}");
    // The factory hands out the same two things under those names.
    expect(WIZARD).toMatch(/get walkthroughVersion\(\) \{\s*return walkthroughVersion;/);
    expect(WIZARD).toMatch(/\n    onWalkthroughKept,\n/);
  });

  it("the in-memory dismissal is set even when localStorage throws", () => {
    const dismiss = fn("dismissForVersion");
    // Found at all: a missing line reads -1, which is "less than" anything.
    expect(dismiss.indexOf("dismissedForVersion = version;")).toBeGreaterThan(-1);
    expect(dismiss.indexOf("dismissedForVersion = version;")).toBeLessThan(
      dismiss.indexOf("localStorage.setItem"),
    );
  });

  it("another tab's close latches this tab's open wizard rather than unmounting it", () => {
    const body = sliceOf(WIZARD, "const onStorage = (ev: StorageEvent) => {", "\n    };");
    expect(body).toMatch(
      /\(ev\.key === WIZARD_DISMISSED_KEY \|\| ev\.key === WIZARD_CLOSED_LAUNCH_KEY\) &&\s*isAutoOpenFirstRun\s*\) \{\s*manuallyReopened = true;/,
    );
    expect(body.indexOf("manuallyReopened = true")).toBeLessThan(
      body.indexOf("wizardClosedLatch.onStorage(ev)"),
    );
  });
});
