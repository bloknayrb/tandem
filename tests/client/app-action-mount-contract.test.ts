/**
 * Shallow composition contract for how `App.svelte` binds the action executor
 * (Unit 9).
 *
 * ## What it pins, and why a source-level check is the right instrument
 *
 * The invariant is a *composition* fact — "App binds the action dependency bag
 * to its own lifetime" — and it has no runtime signature short of mounting the
 * whole App with a Hocuspocus provider. Losing it is silent: delete the
 * `onDestroy` line and every test still passes, because the failure only shows
 * up after an ErrorBoundary recovery remounts App in a shipped build.
 *
 * ## Text position is not execution order, so the check is structural
 *
 * `App.svelte` already contains six other `onDestroy(` calls, so a loose "is
 * there an onDestroy somewhere near a dispose" scan would match across
 * unrelated ones, and a `mountActionExecutor` that had been moved inside a
 * helper function or an `{#if}` would keep it green while never running at
 * mount. The matcher therefore requires the mount call to be a **top-level
 * statement of the instance script** — column 0, the same nesting depth as the
 * `onDestroy` beside it — and requires that `onDestroy` to dispose *that
 * identifier*.
 *
 * ## What else is in this file
 *
 * The App matcher is one of four describes. The others sweep the whole client
 * for a rival mount site and for a re-export that would hide one, pin the shape
 * of the builtin registration, and pin the three call sites that opt into an
 * announced re-entry — that last one because the DEFAULT is easy to test and the
 * opt-ins are the actual user-facing fix, so deleting them is otherwise silent.
 *
 * ## The controls are the load-bearing half
 *
 * A contract check that cannot fail is not a check. The same extracted matcher
 * is run over seven synthetic sources plus two positive controls (the good
 * shape, and a block-bodied `onDestroy` arrow), each a way this could regress:
 * a missing `onDestroy`; disposing a different identifier; two mounts; a mount
 * nested inside a function body; a mount hoisted into `<script module>` or its
 * legacy `context="module"` spelling, both at column 0 and so past the
 * indentation test while running once per module load rather than once per App
 * instance; and a second mount sitting in markup next to an apostrophe, which
 * used to blank the rest of the file. Each must be rejected. Without them this
 * file would be green against a matcher that returned `true` unconditionally.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  readAppSource,
  readBannerStackSource,
  readDialogsSource,
  stripAppComments,
} from "../helpers/app-source";

const ROOT = join(import.meta.dirname, "..", "..");
const APP_SVELTE = join(ROOT, "src", "client", "App.svelte");
const APP_SHORTCUTS = join(ROOT, "src", "client", "hooks", "useAppShortcutDispatch.svelte.ts");
const WIZARD_LIFECYCLE = join(ROOT, "src", "client", "hooks", "useWizardLifecycle.svelte.ts");
/** The dialogs App.svelte mounts through one child (tech-debt step D3.9). */
const APP_DIALOGS = join(ROOT, "src", "client", "shell", "AppDialogs.svelte");

interface ContractResult {
  ok: boolean;
  reason?: string;
}

/**
 * Offset of the `</script>` that closes the tag opened at `from`, or -1.
 *
 * A regex rather than `indexOf` because the opening-tag matches above are
 * case-insensitive (CodeQL js/bad-tag-filter reads a lowercase-only `<script`
 * match as a sanitiser with an uppercase bypass). Searching for a literal
 * lowercase closer while accepting `<SCRIPT>` would run an uppercase block to
 * end-of-file. Neither spelling occurs in `App.svelte` -- Svelte only honours
 * the lowercase tag -- so this is consistency, not a behaviour change.
 */
function closeScriptAt(src: string, from: number): number {
  const m = /<\/script\s*>/i.exec(src.slice(from));
  return m ? from + m.index : -1;
}

/**
 * The `<script>` spans of a Svelte file, as [from, to) offsets into `src`.
 * A file with no `<script` tag at all is one span covering everything — the
 * synthetic controls below are bare JavaScript.
 */
function scriptSpans(src: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const tag of src.matchAll(/<script\b[^>]*>/gi)) {
    const from = tag.index + tag[0].length;
    const close = closeScriptAt(src, from);
    spans.push([from, close === -1 ? src.length : close]);
  }
  return spans.length > 0 ? spans : [[0, src.length]];
}

/** The `<script>` blocks that run once per MODULE rather than per instance. */
/**
 * Blank an HTML comment span to spaces, newlines preserved. Markup comments are
 * where most of the stray apostrophes live, and they are not code in any sense.
 */
function blankHtmlComments(src: string): string {
  return src.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * One source string ready to match against: HTML comments gone, script spans
 * lexed as JavaScript, markup lexed without `'` as a string delimiter.
 * Offsets are preserved throughout, so `moduleScriptRanges` (which reads the RAW
 * source) and this can be compared directly.
 */
function prepare(rawSource: string): string {
  const src = blankHtmlComments(rawSource);
  const spans = scriptSpans(src);
  let out = "";
  let cursor = 0;
  for (const [from, to] of spans) {
    out += blankNonCode(src.slice(cursor, from), '"`');
    out += blankNonCode(src.slice(from, to));
    cursor = to;
  }
  out += blankNonCode(src.slice(cursor), '"`');
  return out;
}

/** The `<script>` blocks that run once per MODULE rather than per instance. */
function moduleScriptRanges(src: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  // Read off the RAW source: `blankNonCode` would have blanked the quotes in
  // `context="module"`, which is exactly how the legacy spelling used to slip
  // past this check while the comment claimed it was covered.
  for (const tag of src.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = tag[1];
    if (!/\bmodule\b/.test(attrs) && !/\bcontext\s*=\s*["']module["']/.test(attrs)) continue;
    const from = tag.index;
    const close = closeScriptAt(src, from);
    ranges.push([from, close === -1 ? src.length : close]);
  }
  return ranges;
}

/**
 * Blank comments and string literals to spaces, so a mention of
 * `mountActionExecutor` inside a comment cannot satisfy — or, worse, break — a
 * count. Offsets are preserved so line/column reasoning stays valid.
 *
 * `quotes` is the load-bearing parameter and the reason this takes one at all.
 * Svelte markup is not JavaScript: an apostrophe in template prose or in an
 * `<!-- -->` comment ("the stack's wrapper", "#1431's fix") opens a pseudo-
 * string that runs to the next apostrophe, often a hundred lines later.
 * Measured with `'` enabled everywhere: 74 of 301 files under `src/client/` had
 * real code blanked, `App.svelte` 700 of 3064 lines — and those spans are the
 * input to BOTH the "exactly one mount" count and the repo-wide sweep, so a
 * rival `mountActionExecutor(` inside one was simply invisible.
 *
 * Blanking markup wholesale is not the fix either: `onclick={() => mount(…)}`
 * is a template expression, and it is real code. So `'` is a delimiter inside
 * `<script>` and not outside it. The residue is that a single-quoted string in
 * a template expression stays visible — which fails toward REPORTING, the safe
 * direction for this check.
 */
function blankNonCode(src: string, quotes = "\"'`"): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const two = src.slice(i, i + 2);
    if (two === "//") {
      while (i < src.length && src[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (two === "/*") {
      while (i < src.length && src.slice(i, i + 2) !== "*/") {
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      out += "  ";
      i += 2;
    } else if (quotes.includes(src[i])) {
      const quote = src[i];
      out += " ";
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === "\\") {
          out += "  ";
          i += 2;
          continue;
        }
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      out += " ";
      i++;
    } else {
      out += src[i];
      i++;
    }
  }
  return out;
}

/**
 * The matcher. Exported shape is deliberately a plain function over a source
 * string so the real file and the synthetic controls go through exactly the
 * same code — a control that exercised a different path would prove nothing.
 */
export function checkActionMountContract(rawSource: string): ContractResult {
  const src = prepare(rawSource);

  // `[ \t]*`, never `\s*`: `\s` matches newlines, so a greedy run would swallow
  // the blank line above the statement and report phantom indentation.
  const mounts = [...src.matchAll(/(^|\n)([ \t]*)const\s+(\w+)\s*=\s*mountActionExecutor\s*\(/g)];
  const anyMountCall = [...src.matchAll(/mountActionExecutor\s*\(/g)];

  if (anyMountCall.length === 0) return { ok: false, reason: "no mountActionExecutor call" };
  if (anyMountCall.length > 1) {
    return { ok: false, reason: `expected exactly one mount, found ${anyMountCall.length}` };
  }
  if (mounts.length !== 1) {
    return { ok: false, reason: "mountActionExecutor result is not bound to a const" };
  }

  // `<script module>` (and its legacy `context="module"` spelling) runs ONCE
  // per module load, not per component instance — so a mount hoisted there is
  // at column 0, passes the indentation test below, and still never re-binds
  // after an ErrorBoundary recovery remounts App. That is precisely the failure
  // this contract exists to prevent, wearing the shape of a pass. Both spellings
  // have a control below; the legacy one is there because an earlier version of
  // this check read the blanked source and silently covered only the modern one.
  const offset = anyMountCall[0].index;
  if (moduleScriptRanges(rawSource).some(([from, to]) => offset >= from && offset < to)) {
    return {
      ok: false,
      reason: "mountActionExecutor is in the module script, not the instance script",
    };
  }

  const [, , indent, identifier] = mounts[0];
  // Top-level statement of the instance script. Any indentation means it sits
  // inside a function, a block, or a conditional — i.e. it may never run at
  // mount, which is the whole property being asserted.
  if (indent.length > 0) {
    return { ok: false, reason: "mountActionExecutor is not a top-level script statement" };
  }

  // The arrow may be expression-bodied or block-bodied; both are the same
  // contract, and pinning only the expression form would turn a harmless
  // reformat into a red test while teaching nothing.
  const disposePattern = new RegExp(
    `(^|\\n)onDestroy\\s*\\(\\s*\\(\\s*\\)\\s*=>\\s*\\{?\\s*${identifier}\\.dispose\\s*\\(\\s*\\)`,
  );
  if (!disposePattern.test(src)) {
    return { ok: false, reason: `no top-level onDestroy disposing "${identifier}"` };
  }

  return { ok: true };
}

describe("App.svelte action-executor composition contract", () => {
  const source = readFileSync(APP_SVELTE, "utf-8");

  it("mounts the executor once at script scope and releases it in onDestroy", () => {
    const result = checkActionMountContract(source);
    expect(result.reason ?? "ok").toBe("ok");
    expect(result.ok).toBe(true);
  });

  it("no longer references the removed global wiring seam", () => {
    expect(source).not.toContain("wireActionDeps");
  });

  // #1818: this toast used to disagree with every other surface's "Restart
  // server" naming, and dangled a "— see logs" clause with no way to reach the
  // logs from the toast. A plain raw-source check is enough here — there is no
  // call-shape assertion that would need `prepare()`, and using it would be
  // actively wrong: `prepare()` blanks the CONTENTS of quoted strings, so a
  // `not.toMatch` run through it would pass against unfixed text too.
  it("names the restart failure toast consistently with every other surface (#1818)", () => {
    expect(source).toContain("Tandem server failed to restart.");
    expect(source).not.toContain("Sidecar failed to restart");
    expect(source).not.toContain("see logs");
  });

  it("does not tear down the builtin REGISTRATION on unmount", () => {
    // Registration is module-scoped and runs once per page load. An
    // onDestroy-driven registry teardown would empty the palette of all its
    // builtins after an ErrorBoundary recovery, with nothing to put them back.
    expect(source).not.toContain("builtinRegistration");
    expect(source).not.toContain("unregisterAction");
  });
});

describe("the executor has exactly one mount site in the whole client", () => {
  it("is not re-exported, so no barrel can hide a call site from the sweep", () => {
    // The one hole `git grep` cannot cover: `export const bind =
    // mountActionExecutor;` in a barrel means the CALLING file never contains
    // the name at all, so it is never a candidate. Forbidding the re-export is
    // what keeps the candidate list complete.
    const out = execFileSync("git", ["grep", "-l", "--", "mountActionExecutor", "src/"], {
      cwd: ROOT,
      encoding: "utf-8",
    });
    const reexporters = out
      .split("\n")
      .filter(Boolean)
      .map((f) => f.trim().replace(/\\/g, "/"))
      .filter((rel) => {
        const src = prepare(readFileSync(join(ROOT, rel), "utf-8"));
        return (
          /export\s*\{[^}]*\bmountActionExecutor\b[^}]*\}/.test(src) ||
          /export\s+(?:const|let|var)\s+\w+\s*=\s*mountActionExecutor\b/.test(src)
        );
      });
    expect(reexporters).toEqual([]);
  });

  it("nothing outside App.svelte mounts an executor", () => {
    // The App.svelte matcher above is scoped to one file, so a second
    // `mountActionExecutor` in some other component would install a rival
    // `current` and pass every check in this file. The repo-wide sweep is what
    // makes "App owns the binding" a fact rather than a convention.
    //
    // `git grep` finds candidate FILES; the call sites are then counted through
    // `blankNonCode`, because prose is what most mentions of the name are — the
    // first draft of this spec failed on a comment in `builtin.svelte.ts` that
    // merely explains where the binding lives.
    const out = execFileSync("git", ["grep", "-l", "--", "mountActionExecutor", "src/"], {
      cwd: ROOT,
      encoding: "utf-8",
    });
    const candidates = out
      .split("\n")
      .filter(Boolean)
      .map((f) => f.trim().replace(/\\/g, "/"));

    const callers = candidates.filter((rel) => {
      const src = prepare(readFileSync(join(ROOT, rel), "utf-8"));
      // Key on the LOCAL BINDING, not the export name. `import { X as bind }`
      // then `bind({...})` installs a rival executor while a name-keyed scan
      // reports the file as a non-caller and drops it — the file still appears
      // in `git grep` (its import line names X), so the sweep goes green with
      // two executors live. The sibling `client-log-callsites.test.ts` already
      // guards its own scan this way.
      const names = new Set<string>();
      for (const imp of src.matchAll(
        /import\s*\{([^}]*)\}\s*from\s*"[^"]*actions\/executor[^"]*"/g,
      )) {
        for (const spec of imp[1].split(",")) {
          const m = /^\s*mountActionExecutor(?:\s+as\s+(\w+))?\s*$/.exec(spec);
          if (m) names.add(m[1] ?? "mountActionExecutor");
        }
      }
      // A file with no import of it can still be the declaring module.
      if (names.size === 0) names.add("mountActionExecutor");
      // Negative lookbehind so the DECLARATION in executor.ts is not counted as
      // a call site; without it the declaring module is indistinguishable from
      // a rival binder.
      return [...names].some((n) => new RegExp(`(?<!function\\s+)\\b${n}\\s*\\(`).test(src));
    });

    // executor.ts declares it; App.svelte calls it. Nothing else may.
    expect(callers.sort()).toEqual(["src/client/App.svelte"]);
  });
});

describe("builtin registration shape", () => {
  const BUILTIN = join(ROOT, "src", "client", "actions", "builtin.svelte.ts");
  // Comments and strings blanked: this file explains BOTH rejected designs in
  // prose, so a raw `toContain` reports the explanation as the violation.
  const source = prepare(readFileSync(BUILTIN, "utf-8"));

  it("declares its re-registration instead of relying on an HMR disposer", () => {
    // vite keys HMR disposers by `ownerPath` and looks them up by
    // `acceptedPath`; vite-plugin-svelte injects no `accept` into a `.svelte.ts`,
    // so a disposer registered here is never looked up and never fires. A
    // reintroduced one would read as working teardown while doing nothing.
    expect(source).not.toContain("import.meta.hot");
    expect(source).toMatch(/registerActions\(BUILTINS,\s*\{\s*replace:\s*true\s*\}\)/);
  });

  it("keeps the four user-initiated scratchpad call sites opting in", () => {
    // The DEFAULT (silent) is unit-tested; the OPT-INS are the user-facing fix,
    // and nothing else notices if they go. Deleting `{ announceBusy: true }`
    // from the palette entry, the Ctrl+N dispatch, the tab menu or the + restores the
    // silent double-press with every spec still green.
    const sites: Array<[string, RegExp]> = [
      [
        "src/client/actions/builtin.svelte.ts",
        /createScratchpad\(\{\s*announceBusy:\s*true\s*\}\)/,
      ],
      // The Ctrl+N dispatch, which left App.svelte with the shortcut table.
      [
        "src/client/hooks/useAppShortcutDispatch.svelte.ts",
        /createScratchpad\(\{\s*announceBusy:\s*true\s*\}\)/,
      ],
      ["src/client/tabs/DocumentTabs.svelte", /createScratchpad\(\{\s*announceBusy:\s*true\s*\}\)/],
      ["src/client/tabs/new-scratchpad.ts", /createScratchpad\(\{\s*announceBusy:\s*true\s*\}\)/],
    ];
    for (const [rel, pattern] of sites) {
      expect(prepare(readFileSync(join(ROOT, rel), "utf-8")), rel).toMatch(pattern);
    }
    // And the debounced auto-open must NOT opt in — it has no gesture behind it.
    const app = prepare(readFileSync(join(ROOT, "src", "client", "App.svelte"), "utf-8"));
    // App.svelte's one remaining call is that auto-open.
    expect(app.match(/createScratchpad\(/g)).toHaveLength(1);
    expect(app.match(/createScratchpad\(\{\s*announceBusy:\s*true\s*\}\)/g)).toBeNull();
  });

  it("keeps the activity-tray Retry announcing an in-flight save", () => {
    // Same class: `triggerSave`'s guard backs a BUTTON, and the opt-in is one
    // deletable object literal away from a click that says nothing.
    // The tray is mounted by AppDialogs.svelte since tech-debt step D3.9.
    const dialogs = prepare(readFileSync(APP_DIALOGS, "utf-8"));
    expect(dialogs).toMatch(
      /triggerSave\(\s*action\.documentId\s*,\s*\{\s*announceBusy:\s*true\s*\}\s*\)/,
    );
  });

  it("does not bind registration to a component lifecycle", () => {
    // An onDestroy-driven registry teardown would empty the palette of every
    // builtin after an ErrorBoundary recovery, with nothing to put them back.
    expect(source).not.toContain("onDestroy");
  });
});

describe("the contract matcher can actually fail", () => {
  const GOOD = [
    "const actionExecutor = mountActionExecutor({",
    "  focusChat,",
    "});",
    "onDestroy(() => actionExecutor.dispose());",
  ].join("\n");

  it("accepts the shape it is meant to accept", () => {
    expect(checkActionMountContract(GOOD).ok).toBe(true);
  });

  const controls: [string, string][] = [
    [
      "mount with no onDestroy",
      "const actionExecutor = mountActionExecutor({});\nonDestroy(() => yjsSync.destroy());",
    ],
    [
      "onDestroy disposes a different identifier",
      "const actionExecutor = mountActionExecutor({});\nonDestroy(() => somethingElse.dispose());",
    ],
    [
      "two mounts",
      [
        "const a = mountActionExecutor({});",
        "onDestroy(() => a.dispose());",
        "const b = mountActionExecutor({});",
      ].join("\n"),
    ],
    [
      "mount nested inside a function body",
      [
        "function wire() {",
        "  const actionExecutor = mountActionExecutor({});",
        "  onDestroy(() => actionExecutor.dispose());",
        "}",
      ].join("\n"),
    ],
    [
      "mount hoisted into the module script",
      [
        "<script module>",
        "const actionExecutor = mountActionExecutor({});",
        "onDestroy(() => actionExecutor.dispose());",
        "</script>",
      ].join("\n"),
    ],
    [
      "mount hoisted into the LEGACY module script",
      [
        '<script context="module">',
        "const actionExecutor = mountActionExecutor({});",
        "onDestroy(() => actionExecutor.dispose());",
        "</script>",
      ].join("\n"),
    ],
    [
      "a second mount hidden in markup that an apostrophe would have blanked",
      [
        "<script>",
        "const actionExecutor = mountActionExecutor({});",
        "onDestroy(() => actionExecutor.dispose());",
        "</script>",
        "<!-- the tab's own wrapper -->",
        "<button onclick={() => mountActionExecutor({})}>go</button>",
      ].join("\n"),
    ],
  ];

  it.each(controls)("rejects: %s", (_name, src) => {
    expect(checkActionMountContract(src).ok).toBe(false);
  });

  it("accepts a block-bodied onDestroy arrow", () => {
    const src = [
      "const actionExecutor = mountActionExecutor({});",
      "onDestroy(() => {",
      "  actionExecutor.dispose();",
      "});",
    ].join("\n");
    expect(checkActionMountContract(src).ok).toBe(true);
  });

  it("is not satisfied by a mention inside a comment or a string", () => {
    const src = [
      "// const actionExecutor = mountActionExecutor({});",
      'const doc = "onDestroy(() => actionExecutor.dispose())";',
    ].join("\n");
    expect(checkActionMountContract(src).ok).toBe(false);
  });
});

// #1713: the wizard can stack over an open Settings modal because
// `isAutoOpenFirstRun` is derived off an async fetch that can flip true at
// any moment, including while Settings is up, and nothing closed Settings
// for that path. No test mounted App.svelte when this was written
// (`app-mount.svelte.test.ts` does since 2026-12-27, with no server behind it; see this file's own
// docblock: an App-level composition fact has no runtime signature short of
// mounting the whole app), and a scoped harness re-mounting just the two
// modals would pass whether or not the real effect exists — it would
// re-implement the sequencing rather than exercise it. A structural
// source-text assertion is the right instrument here, same idiom as the
// action-executor contract above.
describe("App.svelte closes an open Settings modal before the wizard mounts (#1713)", () => {
  const source = readFileSync(APP_SVELTE, "utf-8");

  // Two halves since the wizard's lifecycle left App.svelte (tech-debt D3
  // step 6): the effect lives in `useWizardLifecycle.svelte.ts` and closes
  // Settings through `deps.closeSettings()`, and App.svelte hands in a plain
  // assignment for it.
  const wizard = readFileSync(WIZARD_LIFECYCLE, "utf-8");

  it("has the closing effect textually after shouldShowWizard is declared", () => {
    const derivedIdx = wizard.indexOf("const shouldShowWizard = $derived(");
    expect(derivedIdx).toBeGreaterThan(-1);

    const effectPattern =
      /\$effect\(\(\)\s*=>\s*\{\s*if\s*\(shouldShowWizard\)\s*deps\.closeSettings\(\);\s*\}\);/;
    const match = effectPattern.exec(wizard);
    expect(match).not.toBeNull();
    expect(match?.index ?? -1).toBeGreaterThan(derivedIdx);
  });

  it("App.svelte's closeSettings is a plain write of settingsModalOpen", () => {
    expect(source).toMatch(/\n {2}closeSettings: \(\) => \{\s*settingsModalOpen = false;\s*\},\n/);
  });
});

// #1824 item I: same class as #1713 — the palette can stack over an open
// Settings modal because "toggle-palette" had no guard against
// settingsModalOpen. Same instrument as #1713 above: a structural
// source-text assertion, not a runtime one (the mount test drives no
// palette-over-Settings case).
//
// cr-2 (review round 1) broadened both guards from settingsModalOpen alone
// to every focus-trapping or exclusive surface the palette (and the
// comment-on-selection shortcut) could otherwise stack over: showHelp,
// shouldShowWizard and fileOpenDialogOpen join the set. Runtime coverage for
// the broadened set is the two "cr-2" E2E tests in
// tests/e2e/keyboard-shortcuts.spec.ts (Help modal, file-open dialog) plus
// the toggle-palette guard's own use of shouldShowWizard, which is exercised
// end-to-end by the #1713 wizard-stacking E2E test in
// tests/e2e/integration-wizard.spec.ts.
describe("App.svelte suppresses the palette open path while Settings is open (#1824 item I, cr-2)", () => {
  const source = readFileSync(APP_SVELTE, "utf-8");
  const shortcuts = readFileSync(APP_SHORTCUTS, "utf-8");

  it("guards the open path inside the toggle-palette handler, before the toggle", () => {
    // The shortcut calls the intent, and App.svelte hands `togglePalette`
    // itself in as that intent: by reference, so no wrapper can skip the guard.
    expect(shortcuts).toMatch(
      /"toggle-palette": \(e\) => \{\s*e.preventDefault\(\);\s*deps\.intents\.togglePalette\(\);/,
    );
    expect(source).toMatch(/intents: \{[\s\S]*?\n {4}togglePalette,\n/);
    expect(source).toContain("onCommands={togglePalette}");
    const handlerIdx = source.indexOf("function togglePalette() {");
    expect(handlerIdx).toBeGreaterThan(-1);

    const guardPattern =
      /if\s*\(\s*!untrack\(\(\)\s*=>\s*paletteOpen\)\s*&&\s*\(settingsModalOpen\s*\|\|\s*showHelp\s*\|\|\s*wizardLifecycle\.show\s*\|\|\s*fileOpenDialogOpen\)\s*\)\s*\{\s*return;\s*\}/;
    const guardMatch = guardPattern.exec(source);
    expect(guardMatch, "the open-path guard must exist and cover all four surfaces").not.toBeNull();
    const guardIdx = guardMatch?.index ?? -1;
    expect(guardIdx, "the guard must be inside the toggle-palette handler").toBeGreaterThan(
      handlerIdx,
    );

    const toggleIdx = source.indexOf("paletteOpen = !untrack(() => paletteOpen);", handlerIdx);
    expect(toggleIdx).toBeGreaterThan(-1);
    // The guard must run BEFORE the toggle, or an already-suppressed open
    // still flips the flag before returning.
    expect(guardIdx).toBeLessThan(toggleIdx);
  });

  it("popupSuppressed reads true for all four surfaces, not just settingsModalOpen", () => {
    // Two halves since the shortcut table left App.svelte: the handler asks
    // about every surface, and App.svelte answers each from the right flag.
    const suppressedPattern =
      /const popupSuppressed\s*=\s*deps\.open\.slashMenu\(\)\s*\|\|\s*deps\.open\.findBar\(\)\s*\|\|\s*deps\.open\.palette\(\)\s*\|\|\s*deps\.open\.settings\(\)\s*\|\|\s*deps\.open\.help\(\)\s*\|\|\s*deps\.open\.wizard\(\)\s*\|\|\s*deps\.open\.fileDialog\(\);/;
    expect(suppressedPattern.test(shortcuts)).toBe(true);
    for (const [name, flag] of [
      ["help", "showHelp"],
      ["slashMenu", "slashCommandMenuOpen"],
      ["findBar", "findBarOpen"],
      ["palette", "paletteOpen"],
      ["settings", "settingsModalOpen"],
      ["wizard", "wizardLifecycle.show"],
      ["fileDialog", "fileOpenDialogOpen"],
      ["modelPicker", "wizardLifecycle.modelPickerOpen"],
    ]) {
      expect(source, name).toContain(`    ${name}: () => ${flag},\n`);
    }
  });
});

// cr-3 (review round 1, #1713 follow-up): the closing effect pinned by the
// describe block above only fires on the false→true transition of
// shouldShowWizard — it never re-fires while the wizard is already showing,
// so it cannot stop a LATER Settings open. openSettingsModalWithAck is the
// single choke point every real UI entry point routes through (keyboard
// shortcut, toolbar, command palette, the model-chip shortcut — see its own
// call-site enumeration in App.svelte), so the fix lives there instead of at
// each call site. Runtime coverage is the E2E test in
// tests/e2e/integration-wizard.spec.ts ("Settings shortcut does not stack
// Settings behind an already-open wizard").
describe("App.svelte refuses to open Settings while the wizard is already showing (cr-3)", () => {
  const source = readFileSync(APP_SVELTE, "utf-8");

  it("guards openSettingsModalWithAck before it sets settingsModalOpen", () => {
    const fnIdx = source.indexOf("function openSettingsModalWithAck(");
    expect(fnIdx).toBeGreaterThan(-1);

    const guardPattern = /if\s*\(wizardLifecycle\.show\)\s*return;/;
    const guardMatch = guardPattern.exec(source);
    expect(guardMatch, "the wizard-open guard must exist").not.toBeNull();
    const guardIdx = guardMatch?.index ?? -1;
    expect(guardIdx, "the guard must be inside openSettingsModalWithAck").toBeGreaterThan(fnIdx);

    const setIdx = source.indexOf("settingsModalOpen = true;", fnIdx);
    expect(setIdx).toBeGreaterThan(-1);
    expect(guardIdx, "the guard must run before settingsModalOpen is set").toBeLessThan(setIdx);

    // A refused open must leave no target behind for a later one to replay.
    const lastGuardIdx = source.indexOf("if (wizardLifecycle.modelPickerOpen) return;", fnIdx);
    const targetIdx = source.indexOf("settingsTarget.request(", fnIdx);
    expect(lastGuardIdx).toBeGreaterThan(fnIdx);
    expect(targetIdx, "the target must be set after every guard").toBeGreaterThan(lastGuardIdx);
    expect(targetIdx).toBeLessThan(setIdx);
  });
});

// #1708 (review round 1): the `save` shortcut had a third branch nobody had
// walked — the active tab IS in source view but focus sits outside the source
// container (chat, the rail, a toolbar button). `sourceCommandsForEvent` keys
// off the EVENT TARGET, so it resolved nothing there, and a bare
// `if (documentWorkspace.inSourceView) return;` ran AFTER `preventDefault()`:
// no save, no message, and the browser's own Save dialog suppressed too, on
// every press for as long as source view stayed open. Same instrument as the
// describes above, a text pin, and it only catches the guard coming back under
// its own name: an early return spelled some other way passes it. The runtime
// half, tests/e2e/source-view.spec.ts ("Ctrl+S from outside the source pane"),
// is the real guard.
describe("Ctrl+S is never a dead key in source view (#1708)", () => {
  const source = readFileSync(APP_SHORTCUTS, "utf-8");

  it("falls through to the save funnel instead of returning on inSourceView", () => {
    const from = source.indexOf("\n    save: (e) => {");
    expect(from, "the save shortcut handler must exist").toBeGreaterThan(-1);
    const to = source.indexOf('\n    "save-as": (e) => {', from);
    expect(to, "the save handler must be followed by the save-as handler").toBeGreaterThan(from);

    // `prepare()` preserves offsets, so the RAW indices above address the same
    // span of the comment-blanked source. Blanking is what makes this honest:
    // the handler's own comment explains the guard that was removed, and a raw
    // scan would read that explanation as the violation.
    const handler = prepare(source).slice(from, to);

    // The fallthrough `save-as` has always had. Source view is not a special
    // case for it: `saveExactTarget` routes a source-view tab through its
    // registered commands, which commit the draft before anything persists.
    expect(handler).toMatch(
      /deps\.workspace\(\)\.saveDocumentTarget\(\s*deps\.yjsSync\.activeTabId\s*,/,
    );
    // The word itself, anywhere in the handler: the guard could come back
    // spelled through any accessor, and the handler has no other use for it.
    expect(handler).not.toMatch(/inSourceView/);
    // And the shortcut cannot learn it at all: the workspace it is handed has
    // no such member.
    expect(source).not.toMatch(/"inSourceView"/);
  });
});

// Tech-debt step D3.4: the shortcut table reaches App.svelte's state through
// the object App.svelte hands `createAppShortcutDispatch`. The table's own
// test runs against stand-ins and `app-mount.svelte.test.ts` presses only the
// keys whose effect shows in the rendered structure, so a getter answering
// from the wrong value, or an intent wrapped in a lambda that does something
// else, has no other witness for the entries below.
describe("App.svelte wires the shortcut table to its own state", () => {
  const source = prepare(readFileSync(APP_SVELTE, "utf-8"));
  const from = source.indexOf("createAppShortcutDispatch({");
  const call = source.slice(from, source.indexOf("\n});", from));

  it("is called exactly once", () => {
    expect(from).toBeGreaterThan(-1);
    expect(source.match(/createAppShortcutDispatch\(/g)).toHaveLength(1);
  });

  it.each([
    "  editor: () => editor,",
    "  yjsSync,",
    "  modeState,",
    "  railContent,",
    "  workspace: () => documentWorkspace,",
    "  review: () => review,",
    "  settings: () => settingsState.settings,",
    "  visibleAnnotations: () => visibleAnnotations,",
    "  shortcutOverrides: () => shortcutOverrides,",
    "  pmdRailId: () => pmdRailId,",
    "  leftRailVisible: () => effectiveLeftVisible,",
    "  notify: (n) => notifications.push(n),",
    "    docModal: () => docModals.anyOpen,",
    // By reference: a wrapper could do anything.
    "    focusChat,",
    "    openSettings: openSettingsModalWithAck,",
    "    requestOpenFile,",
    "    setAuthorshipVisible,",
    "    toggleFormattingBar,",
    "    toggleLeftPanel,",
    "    toggleRightPanel,",
  ])("%s", (line) => {
    expect(call).toContain(`\n${line}\n`);
  });

  it("each counter intent bumps its own counter, and the find intent sets the scope first", () => {
    const flat = call.replace(/\s+/g, " ");
    expect(flat).toContain("toggleHelp: () => { showHelp = untrack(() => !showHelp); },");
    expect(flat).toContain(
      "openFindBar: (scope) => { findBarForceScope = scope; findBarOpen = true; },",
    );
    expect(flat).toContain("focusOutline: () => { outlineFocusTrigger += 1; },");
    expect(flat).toContain("focusCommentComposer: () => { commentFocusTrigger += 1; },");
    expect(flat).toContain("openNewTabMenu: () => { newTabMenuTrigger += 1; },");
    expect(flat).toContain("startRenameTab: () => { renameTabTrigger += 1; },");
  });
});

// Tech-debt step D3.5: two more controllers read App.svelte's state through the
// object they are handed. Their own tests run against stand-ins, so a getter
// answering from the wrong value has no other witness; and the status bar's
// three drift actions are all `() => void`, so swapped props typecheck.
describe("App.svelte wires the send-time notice and the working-folder nudge", () => {
  // Comments stripped, strings kept (`prepare` blanks strings, and one line
  // here compares against one).
  const source = readAppSource();
  const callOf = (name: string): string => {
    const from = source.indexOf(`${name}({`);
    expect(from).toBeGreaterThan(-1);
    expect(source.split(`${name}(`)).toHaveLength(2);
    return source.slice(from, source.indexOf("\n});", from) + 4);
  };

  it("the send-time notice", () => {
    expect(callOf("createAddressedAiNotice")).toBe(
      [
        "createAddressedAiNotice({",
        '  isSolo: () => modeState.tandemMode === "solo",',
        "  aiReadiness,",
        "  localPeriodNow: () => chatAnswererView.localPeriodNow,",
        "  chatResumePending: () => claudeControls.resume.pending,",
        "  acp,",
        "  notifications,",
        "  aiCtaHandler: claudeControls.aiCtaHandler,",
        "});",
      ].join("\n"),
    );
  });

  it("the working-folder nudge, its two re-probes and the status bar's four props", () => {
    expect(callOf("createCwdDriftNudge")).toBe(
      [
        "createCwdDriftNudge({",
        "  activeDocPath: () => yjsSync.tabs.find((t) => t.id === yjsSync.activeTabId)?.filePath ?? null,",
        "  aiReadiness,",
        "  notifications,",
        "  relaunchHere: relaunchClaudeHere,",
        "});",
      ].join("\n"),
    );
    // The two re-probes after a launcher action moved with the controls
    // (tech-debt D3.8); App hands them the nudge whole.
    expect(
      stripAppComments(
        readFileSync(join(ROOT, "src/client/hooks/useClaudeControls.svelte.ts"), "utf-8"),
      ),
    ).toContain(
      [
        "    setTimeout(() => deps.cwdDriftNudge.refresh(), 2_000);",
        "    setTimeout(() => deps.cwdDriftNudge.refresh(), 5_000);",
      ].join("\n"),
    );
    expect(source).toContain("\n  cwdDriftNudge,\n  acp,\n");
    expect(source).toContain(
      [
        "        cwdDriftView={cwdDriftNudge.view}",
        "        onRelaunchInFolder={cwdDriftNudge.relaunch}",
        "        onDismissDrift={cwdDriftNudge.dismiss}",
        "        onOptOutDrift={cwdDriftNudge.optOut}",
      ].join("\n"),
    );
  });
});

// The setup wizard's lifecycle left App.svelte (tech-debt step D3.6). What the
// factory does with its inputs is unit-tested (`wizard-lifecycle.svelte.test.ts`);
// what App.svelte hands it, and where its results go, has no runtime signature
// short of driving every surface, so it is pinned here line by line. A swapped
// pair (help for palette, show for modelPickerOpen) typechecks.
describe("App.svelte wires the setup wizard's lifecycle", () => {
  const source = readAppSource();

  it("hands createWizardLifecycle each input from the state of the same name", () => {
    const from = source.indexOf("const wizardLifecycle = createWizardLifecycle({");
    expect(from).toBeGreaterThan(-1);
    const to = source.indexOf("\n});", from);
    expect(to).toBeGreaterThan(from);
    expect(source.slice(from, to + 4)).toBe(
      [
        "const wizardLifecycle = createWizardLifecycle({",
        "  firstRun,",
        "  notifications,",
        "  connectAi: claudeControls.connectAi,",
        "  models: modelsStore,",
        "  aiReadiness,",
        "  aiOff: () => licenseStore.ui.aiOff,",
        '  isSolo: () => modeState.tandemMode === "solo",',
        "  settingsOpen: () => settingsModalOpen,",
        "  closeSettings: () => {",
        "    settingsModalOpen = false;",
        "  },",
        "  helpOpen: () => showHelp,",
        "  paletteOpen: () => paletteOpen,",
        "  fileOpenDialogOpen: () => fileOpenDialogOpen,",
        "});",
      ].join("\n"),
    );
    // Created once, and never destructured (a destructured getter is a dead copy).
    expect(source.match(/createWizardLifecycle\(/g)).toHaveLength(1);
    expect(source).not.toMatch(/\}\s*=\s*wizardLifecycle\b/);
    // AppDialogs.svelte and BannerStack.svelte are handed the object whole and
    // must read it live too.
    expect(readDialogsSource()).not.toMatch(/\}\s*=\s*wizardLifecycle\b/);
    expect(readBannerStackSource()).not.toMatch(/\}\s*=\s*wizardLifecycle\b/);
    // The same for the stale-chat clock (tech-debt D3.7); the who-answers
    // view's guard is in app-chat-answerer-wiring.test.ts.
    expect(source).not.toMatch(/\}\s*=\s*chatStaleClock\b/);
  });

  it("mounts the wizard and the chat offer from the lifecycle's own values", () => {
    // The chat offer is mounted by App.svelte; the wizard and the model window
    // by AppDialogs.svelte, which App hands the lifecycle object whole (that
    // mount is pinned in app-dialogs-wiring.test.ts).
    for (const line of [
      "claudeCodeOfferEligible={wizardLifecycle.claudeCodeOfferOk}",
      "onClaudeCodeOfferSetup={wizardLifecycle.openAtClaudeCodeOffer}",
      "onClaudeCodeOfferDismiss={wizardLifecycle.dismissClaudeCodeOffer}",
    ]) {
      expect(source.split(line), line).toHaveLength(2);
    }
    const dialogs = readDialogsSource();
    for (const line of [
      "{#if wizardLifecycle.show}",
      "onClose={wizardLifecycle.close}",
      "walkthroughVersion={wizardLifecycle.walkthroughVersion}",
      "onWalkthroughKept={wizardLifecycle.onWalkthroughKept}",
      "focusClaudeCodeOffer={wizardLifecycle.focusClaudeCodeOffer}",
      "{#if wizardLifecycle.modelPickerOpen}",
      "onComplete={wizardLifecycle.dismissModelPicker}",
    ]) {
      expect(dialogs.split(line), line).toHaveLength(2);
    }
  });

  it("the factory returns each value under the name App.svelte reads", () => {
    const wizard = readFileSync(WIZARD_LIFECYCLE, "utf-8");
    const from = wizard.lastIndexOf("\n  return {");
    expect(from).toBeGreaterThan(-1);
    const ret = wizard.slice(from).replace(/\s+/g, " ");
    expect(ret).toBe(
      [
        " return {",
        "get show() { return shouldShowWizard; },",
        "get walkthroughVersion() { return walkthroughVersion; },",
        "get focusClaudeCodeOffer() { return wizardFocusClaudeCodeOffer; },",
        "get modelPickerOpen() { return modelPickerOpen; },",
        "get claudeCodeOfferOk() { return claudeCodeOfferOk; },",
        "close: closeIntegrationWizard,",
        "onWalkthroughKept,",
        "openAtClaudeCodeOffer: openWizardAtClaudeCodeOffer,",
        "dismissClaudeCodeOffer: claudeCodeOfferDismissed.mark,",
        "dismissModelPicker,",
        "}; } ",
      ].join(" "),
    );
  });
});
