import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ModelPickerOfferInput,
  shouldOfferModelPicker,
  wizardCloseReason,
} from "../../src/client/utils/model-first-run";
import type { ApplyItemResult } from "../../src/shared/integrations/contract";
import {
  readAppSource,
  readBannerStackSource,
  readDialogsSource,
  stripAppComments,
} from "../helpers/app-source";

/**
 * #1123, ADR-039 item 21 as amended by W1 ("Cheaper: tied to the setup
 * wizard"): the first-run local-model window is offered once, decided when the
 * integration wizard closes. The pure halves are tested here; App's wiring is
 * pinned from its comment-stripped source (`app-mount.svelte.test.ts` mounts App
 * and closes a first-run wizard, but never offers this window).
 */

// Every input set so the window IS offered; each case below flips exactly one.
function offer(overrides: Partial<ModelPickerOfferInput> = {}): ModelPickerOfferInput {
  return {
    reason: "claude-set-up",
    autoOpened: true,
    manuallyReopened: false,
    walkthrough: false,
    loaded: true,
    savedModelCount: 0,
    wizardShowing: false,
    settingsOpen: false,
    helpOpen: false,
    paletteOpen: false,
    fileOpenDialogOpen: false,
    dismissed: false,
    pageCannotChangeModels: false,
    ...overrides,
  };
}

describe("shouldOfferModelPicker (R1.1)", () => {
  it("offers when Claude was set up in an auto-opened wizard and nothing else holds it back", () => {
    expect(shouldOfferModelPicker(offer())).toBe(true);
  });

  it("offers after the v1.0 walkthrough on a new install (#2453, criterion a)", () => {
    expect(shouldOfferModelPicker(offer({ walkthrough: true, reason: "claude-set-up" }))).toBe(
      true,
    );
  });

  it("outside the walkthrough, a Claude setup over an existing one still offers, as before", () => {
    expect(shouldOfferModelPicker(offer({ reason: "claude-set-up-again" }))).toBe(true);
  });

  const notOffered: Array<[string, Partial<ModelPickerOfferInput>]> = [
    ["the wizard closed without setting Claude up", { reason: "other" }],
    ["the wizard did not open by itself", { autoOpened: false }],
    ["the wizard was taken over by hand", { manuallyReopened: true }],
    [
      "the v1.0 walkthrough set Claude up over an existing setup (#2453)",
      { walkthrough: true, reason: "claude-set-up-again" },
    ],
    ["the model list has not loaded", { loaded: false }],
    ["a model is saved, with no default (RW-1)", { savedModelCount: 1 }],
    ["the wizard still reads as showing", { wizardShowing: true }],
    ["Settings is open", { settingsOpen: true }],
    ["Help is open", { helpOpen: true }],
    ["the command palette is open", { paletteOpen: true }],
    ["the file-open dialog is open", { fileOpenDialogOpen: true }],
    ["the window was dismissed before", { dismissed: true }],
    ["the page is not Tandem's own window (#2404)", { pageCannotChangeModels: true }],
  ];
  for (const [name, o] of notOffered) {
    it(`not offered: ${name}`, () => {
      expect(shouldOfferModelPicker(offer(o))).toBe(false);
    });
  }
});

describe("wizardCloseReason", () => {
  const code = { id: "c", config: { kind: "claude-code" } };
  const desktop = { id: "d", config: { kind: "claude-desktop" } };
  const other = { id: "o", config: { kind: "other-mcp" } };
  const row = (id: string, status: ApplyItemResult["status"]): ApplyItemResult => ({ id, status });

  it("Done with a Claude Code row applied", () => {
    expect(wizardCloseReason("done", [row("c", "applied")], [code], false)).toBe("claude-set-up");
  });
  it("Done with a Claude Desktop row applied", () => {
    expect(wizardCloseReason("done", [row("d", "applied")], [desktop], false)).toBe(
      "claude-set-up",
    );
  });
  it("Done with a Claude row skipped or errored, or only other MCP applied", () => {
    expect(wizardCloseReason("done", [row("c", "skipped")], [code], false)).toBe("other");
    expect(wizardCloseReason("done", [row("d", "error")], [desktop], false)).toBe("other");
    expect(wizardCloseReason("done", [row("o", "applied")], [other], false)).toBe("other");
  });
  it("Claude applied over an existing setup is claude-set-up-again (#2453)", () => {
    expect(wizardCloseReason("done", [row("c", "applied")], [code], true)).toBe(
      "claude-set-up-again",
    );
    expect(wizardCloseReason("done", [row("c", "skipped")], [code], true)).toBe("other");
    expect(wizardCloseReason("connect", [], [code], true)).toBe("other");
  });
  it("a row with no matching pick does not count", () => {
    expect(wizardCloseReason("done", [row("x", "applied")], [code], false)).toBe("other");
  });
  it("any other step is other, even with Claude rows applied", () => {
    for (const step of ["connect", "applying", "error"]) {
      expect(wizardCloseReason(step, [row("c", "applied")], [code], false)).toBe("other");
    }
  });
});

/** The body of `function <name>(` in the stripped App text, by brace count. */
function functionBody(app: string, name: string): string {
  const start = app.indexOf(`function ${name}(`);
  expect(start, `App defines ${name}`).toBeGreaterThan(-1);
  const open = app.indexOf("{", app.indexOf(")", start));
  let depth = 0;
  for (let i = open; i < app.length; i++) {
    if (app[i] === "{") depth++;
    else if (app[i] === "}") {
      depth--;
      if (depth === 0) return app.slice(open, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

/** The body of the dispatch-table entry `"<id>": (e…) => {`, by brace count. */
function dispatchBody(app: string, id: string): string {
  const start = app.indexOf(`"${id}": (e`);
  expect(start, `App dispatches ${id}`).toBeGreaterThan(-1);
  const open = app.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < app.length; i++) {
    if (app[i] === "{") depth++;
    else if (app[i] === "}") {
      depth--;
      if (depth === 0) return app.slice(open, i + 1);
    }
  }
  throw new Error(`unterminated ${id}`);
}

// Pins read App's comment-stripped text (`readAppSource`), so a comment cannot
// satisfy one; the limits of that strip are in `tests/helpers/app-source.ts`.
describe("App.svelte wires the first-run local-model window (#1123, R1)", () => {
  const app = readAppSource();
  // The wizard's lifecycle, the window's state included, is in its own module
  // since tech-debt step D3.6. App.svelte hands in its dialog flags as getters.
  const wiz = stripAppComments(
    readFileSync(join(process.cwd(), "src/client/hooks/useWizardLifecycle.svelte.ts"), "utf-8"),
  );
  const close = functionBody(wiz, "closeIntegrationWizard");
  // The wizard and the window are mounted by AppDialogs.svelte since tech-debt
  // step D3.9; App.svelte hands it the lifecycle object whole.
  const dialogs = readDialogsSource();

  it("captures the wizard's state at the top of closeIntegrationWizard, before its writes", () => {
    const writes = [
      "dismissForVersion(",
      "wizardClosedLatch.mark()",
      "manuallyReopened = false",
    ].map((w) => {
      const at = close.indexOf(w);
      expect(at, w).toBeGreaterThan(-1);
      return at;
    });
    const firstWrite = Math.min(...writes);
    for (const capture of [
      "const closeWasAutoOpen = isAutoOpenFirstRun;",
      "const closeWasManual = manuallyReopened;",
      "const closeWasWalkthrough = deps.firstRun.walkthrough;",
    ]) {
      const at = close.indexOf(capture);
      expect(at, capture).toBeGreaterThan(-1);
      expect(at, `${capture} before the first write`).toBeLessThan(firstWrite);
    }
  });

  it("decides after all three of the handler's writes, from the captured values", () => {
    const flat = close.replace(/\s+/g, " ");
    const decide = flat.indexOf("if ( shouldOfferModelPicker(");
    expect(decide, "the offer statement").toBeGreaterThan(-1);
    // After the LAST of the three: a decision before `wizardClosedLatch.mark()`
    // or `dismissForVersion(` would read the closing wizard as still open.
    for (const write of [
      "dismissForVersion(",
      "wizardClosedLatch.mark()",
      "manuallyReopened = false",
    ]) {
      // The LAST occurrence: a second write after the decision (a scratch
      // second `wizardClosedLatch.mark()`) must fail this, not hide behind the first.
      const at = flat.lastIndexOf(write);
      expect(at, write).toBeGreaterThan(-1);
      expect(decide, `the decision after ${write}`).toBeGreaterThan(at);
    }
    // The whole argument, field by field: the wizard's own reason, the three
    // captures, the live store and dialog state read AFTER the writes (never a
    // value captured at the top), the dismissal and the page's own verdict.
    const call = flat.slice(flat.indexOf("shouldOfferModelPicker("));
    expect(call).toMatch(
      new RegExp(
        [
          "^shouldOfferModelPicker\\(\\{ reason,",
          "autoOpened: closeWasAutoOpen,",
          "manuallyReopened: closeWasManual,",
          "walkthrough: closeWasWalkthrough,",
          "loaded: deps\\.models\\.loaded,",
          "savedModelCount: deps\\.models\\.models\\.length,",
          "wizardShowing: shouldShowWizard,",
          "settingsOpen: deps\\.settingsOpen\\(\\),",
          "helpOpen: deps\\.helpOpen\\(\\),",
          "paletteOpen: deps\\.paletteOpen\\(\\),",
          "fileOpenDialogOpen: deps\\.fileOpenDialogOpen\\(\\),",
          "dismissed: modelPickerDismissed,",
          'pageCannotChangeModels: modelsPageAccess\\(\\) === "foreign",',
          "\\}\\) \\) modelPickerShown = true;",
        ].join(" "),
      ),
    );
    // The other half: App.svelte answers each getter from the flag of the same
    // name. Swapping two (help for palette) would still typecheck.
    const lifecycleCall = app.slice(app.indexOf("createWizardLifecycle({"));
    const args = lifecycleCall.slice(0, lifecycleCall.indexOf("\n});") + 1);
    for (const line of [
      "  models: modelsStore,",
      "  settingsOpen: () => settingsModalOpen,",
      "  helpOpen: () => showHelp,",
      "  paletteOpen: () => paletteOpen,",
      "  fileOpenDialogOpen: () => fileOpenDialogOpen,",
    ]) {
      expect(args, line).toContain(`\n${line}\n`);
    }
    // `reason` is the handler's own parameter, defaulting to "other".
    expect(wiz).toMatch(
      /function closeIntegrationWizard\(reason: WizardCloseReason = "other"\): void \{/,
    );
  });

  it("writes modelPickerShown true once (in closeIntegrationWizard) and false once (in dismissModelPicker)", () => {
    // Declared exactly once, false, as `$state`.
    expect(wiz.match(/\blet modelPickerShown\b/g)).toHaveLength(1);
    expect(wiz).toContain("let modelPickerShown = $state(false);");
    // App.svelte only reads the window's state, through the lifecycle object.
    expect(app).not.toContain("modelPickerShown");
    expect(dialogs).not.toContain("modelPickerShown");
    // Every other write, in any assignment form (`=`, `||=`, `&&=`, `??=`).
    // The declaration is not a write.
    const writes = [
      ...wiz.matchAll(/(?<!let )\bmodelPickerShown\s*(\|\|=|&&=|\?\?=|=(?!=))\s*([^;\n]*)/g),
    ].map((m) => `${m[1]} ${m[2].trim()}`);
    expect(writes.sort()).toEqual(["= false", "= true"]);
    expect(close).toMatch(/modelPickerShown = true;/);
    expect(functionBody(wiz, "dismissModelPicker")).toMatch(/modelPickerShown = false;/);
  });

  it("the wizard's close reason reaches closeIntegrationWizard", () => {
    // Passed by reference, so the wizard's `onClose(reason)` argument arrives.
    // A wrapper such as `() => closeIntegrationWizard()` would drop it.
    expect(dialogs).toMatch(
      /<IntegrationWizardModal\s+open=\{true\}\s+onClose=\{wizardLifecycle\.close\}/,
    );
    expect(wiz).toMatch(/\n {4}close: closeIntegrationWizard,\n/);
  });

  it("mounts the window on the shown state alone", () => {
    expect(wiz).toMatch(/const modelPickerOpen = \$derived\(modelPickerShown\);/);
    expect(wiz).toMatch(/get modelPickerOpen\(\) \{\s*return modelPickerOpen;\s*\}/);
    expect(wiz).toMatch(/\n {4}dismissModelPicker,\n/);
    expect(dialogs).toMatch(
      /\{#if wizardLifecycle\.modelPickerOpen\}\s*<FirstRunModelPickerModal\s+onComplete=\{wizardLifecycle\.dismissModelPicker\}\s+onNotify=\{\(n\) => notifications\.push\(n\)\}\s*\/>/,
    );
    // Exactly one mount, and the only block around it is that `{#if}`: a mount
    // nested under another condition, or a second mount elsewhere, could
    // unmount or remount a shown window (R1.2: once shown, it stays).
    // The blocks open around the one mount of `tag` in a component's markup.
    const blocksAround = (src: string, tag: string): string[] => {
      const markup = src.slice(src.indexOf("</script>"));
      expect(markup.match(new RegExp(`<${tag}\\b`, "g")), tag).toHaveLength(1);
      const mountAt = markup.indexOf(`<${tag}`);
      const open: string[] = [];
      for (const m of markup
        .slice(0, mountAt)
        .matchAll(
          /\{#(if|each|await|key|snippet)\b[^}]*\}|\{\/(if|each|await|key|snippet)\}|\{:(else|then|catch)\b[^}]*\}/g,
        )) {
        if (m[1]) open.push(m[0]);
        else if (m[2]) open.pop();
        // An `{:else ...}` (or an await's `{:then}` / `{:catch}`) is recorded
        // against the block on top of the stack: a mount inside a branch is not
        // a mount inside the block's first arm.
        else open[open.length - 1] += m[0];
      }
      return open;
    };
    // App mounts the dialogs once, in the app shell's own block's `{:else}`
    // (which holds the whole app; `yjsSync.ready` goes false only at
    // teardown), and never mounts the window itself.
    expect(blocksAround(app, "AppDialogs")).toEqual(["{#if !yjsSync.ready}{:else}"]);
    expect(app).not.toContain("<FirstRunModelPickerModal");
    // Inside the dialogs, the window's own first arm: nothing else.
    expect(blocksAround(dialogs, "FirstRunModelPickerModal")).toEqual([
      "{#if wizardLifecycle.modelPickerOpen}",
    ]);
  });

  it("the tutorial waits behind the window (R1.5)", () => {
    // The tutorial strip is mounted by BannerStack.svelte (tech-debt step D3.10).
    expect(readBannerStackSource()).toContain(
      "{#if tutorial.tutorialActive && !wizardLifecycle.show && !wizardLifecycle.modelPickerOpen}",
    );
  });

  it("nothing opens over the window (R1.4), each refusal before its handler opens anything", () => {
    const flat = (t: string) => t.replace(/\s+/g, " ");
    // Settings: the wizard's guard, then this one, as the first two statements.
    expect(flat(functionBody(app, "openSettingsModalWithAck"))).toMatch(
      /^\{ if \(wizardLifecycle\.show\) return; if \(wizardLifecycle\.modelPickerOpen\) return; /,
    );
    // The file-open dialog: its first statement.
    expect(flat(functionBody(app, "requestOpenFile"))).toMatch(
      /^\{ if \(wizardLifecycle\.modelPickerOpen\) return Promise\.resolve\(\); return openFileForRuntime\(/,
    );
    // Help's shortcut: before it claims the key or toggles Help.
    // The shortcut table is in its own module since tech-debt step D3.4; it
    // asks `deps.open.modelPicker()`, which App.svelte answers from the flag.
    const shortcuts = stripAppComments(
      readFileSync(
        join(process.cwd(), "src/client/hooks/useAppShortcutDispatch.svelte.ts"),
        "utf-8",
      ),
    );
    expect(app).toContain("    modelPicker: () => wizardLifecycle.modelPickerOpen,\n");
    const help = dispatchBody(shortcuts, "toggle-help");
    const helpGuard = help.indexOf("if (deps.open.modelPicker()) return;");
    expect(helpGuard).toBeGreaterThan(-1);
    expect(helpGuard).toBeLessThan(help.indexOf("e.preventDefault()"));
    const helpToggle = help.indexOf("deps.intents.toggleHelp()");
    expect(helpToggle).toBeGreaterThan(-1);
    expect(helpGuard).toBeLessThan(helpToggle);
    // The palette: before the toggle.
    expect(dispatchBody(shortcuts, "toggle-palette")).toContain("deps.intents.togglePalette();");
    expect(app).toMatch(/intents: \{[\s\S]*?\n {4}togglePalette,\n/);
    const palette = app.slice(
      app.indexOf("function togglePalette() {"),
      app.indexOf("let fileOpenDialogOpen"),
    );
    const paletteGuard = palette.indexOf(
      "if (!untrack(() => paletteOpen) && wizardLifecycle.modelPickerOpen) return;",
    );
    expect(paletteGuard).toBeGreaterThan(-1);
    expect(paletteGuard).toBeLessThan(
      palette.indexOf("paletteOpen = !untrack(() => paletteOpen);"),
    );
    expect(app).toMatch(
      /onOpenHelp=\{\(\) => \{\s*if \(!wizardLifecycle\.modelPickerOpen\) showHelp = true;\s*\}\}/,
    );
    // The comment shortcut does not open a composer or toast behind its scrim.
    const suppressed = shortcuts.indexOf("if (popupSuppressed) {");
    expect(suppressed).toBeGreaterThan(-1);
    expect(shortcuts.slice(suppressed, suppressed + 200)).toMatch(
      /if \(popupSuppressed\) \{[\s\S]*?return;\s*\}\s*if \(deps\.open\.modelPicker\(\)\) return;/,
    );
  });

  it("retries the model list on connect inside a .then, after a failed load, once per connection (R1.1a)", () => {
    // In `hooks/useConnectRechecks.svelte.ts` since tech-debt D3.7; App hands
    // it the connection flag and the two stores, whole.
    const rechecks = stripAppComments(
      readFileSync(join(process.cwd(), "src/client/hooks/useConnectRechecks.svelte.ts"), "utf-8"),
    );
    const call = app.indexOf("createConnectRechecks({");
    expect(call).toBeGreaterThan(-1);
    expect(app.slice(call, app.indexOf("\n});", call) + 4)).toBe(
      [
        "createConnectRechecks({",
        "  connected: () => yjsSync.connected,",
        "  firstRun,",
        "  models: modelsStore,",
        "});",
      ].join("\n"),
    );
    expect(app.match(/createConnectRechecks\(/g)).toHaveLength(1);
    expect(app).not.toContain("modelsStore.reload()");
    const at = rechecks.indexOf("deps.models.reload()");
    expect(at).toBeGreaterThan(-1);
    const effect = rechecks.slice(rechecks.lastIndexOf("$effect(", at), at);
    expect(effect).toMatch(/deps\.connected\(\)/);
    // Only after a FAILED load, never while one runs, never once loaded: a
    // retry before the boot load would load the pre-reconcile list.
    expect(effect).toMatch(
      /if \(deps\.models\.loaded \|\| !deps\.models\.loadFailed \|\| deps\.models\.loading\) return;/,
    );
    // The latch: a plain `let` (not `$state`), tested in an early return and
    // set before the continuation. Without it a failed retry would re-fire
    // this effect (it reads `loading`) against the server in a loop.
    expect(rechecks).toContain("let modelsReloadTriedThisConnection = false;");
    const tested = effect.indexOf("if (modelsReloadTriedThisConnection) return;");
    const set = effect.indexOf("modelsReloadTriedThisConnection = true;");
    expect(tested).toBeGreaterThan(-1);
    expect(set).toBeGreaterThan(tested);
    expect(effect.indexOf(".then(")).toBeGreaterThan(set);
    // A disconnect re-arms the retry, so a later reconnect retries a failed one.
    expect(effect).toMatch(
      /if \(!deps\.connected\(\)\) \{\s*modelsReloadTriedThisConnection = false;\s*return;\s*\}/,
    );
    expect(effect).toMatch(
      /\.then\(\(\) => \{\s*if \(!deps\.models\.loaded && !deps\.models\.loading\) return $/,
    );
    // Nothing else writes the latch: every assignment in the hook, in any form,
    // the declaration excluded, is the reset and the set above.
    const writes = [
      ...rechecks.matchAll(
        /(?<!let )\bmodelsReloadTriedThisConnection\s*(\|\|=|&&=|\?\?=|=(?!=))\s*([^;\n]*)/g,
      ),
    ].map((m) => `${m[1]} ${m[2].trim()}`);
    expect(writes.sort()).toEqual(["= false", "= true"]);
    expect(app).not.toContain("modelsReloadTriedThisConnection");
    expect(dialogs).not.toContain("modelsReloadTriedThisConnection");
  });

  it("no longer derives the window from the registry", () => {
    expect(app).not.toMatch(/shouldShowModelPicker|resolveModelFirstRunNeeded/);
    expect(dialogs).not.toMatch(/shouldShowModelPicker|resolveModelFirstRunNeeded/);
  });
});

// No test drives the window's decision through a mounted App.svelte, so the
// wiring of that input is pinned from the wizard lifecycle's source: the
// decision is fed the page's OWN origin verdict, which is fixed for a page
// load. It must not be fed the refusal latch.
describe("the wizard lifecycle feeds the window the page's own-window verdict (#2404)", () => {
  const wiz = readFileSync(
    join(import.meta.dirname, "..", "..", "src", "client", "hooks", "useWizardLifecycle.svelte.ts"),
    "utf8",
  );

  it("pageCannotChangeModels is the page-origin classification, not the latch", () => {
    expect(wiz).toMatch(/pageCannotChangeModels:\s*modelsPageAccess\(\)\s*===\s*"foreign"/);
    expect(wiz).not.toMatch(/pageCannotChangeModels:[^\n]*blocked/);
  });
});
