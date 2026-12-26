/**
 * Regression pin for the NSIS pre-uninstall hook (#1236).
 *
 * WHAT THIS IS: a pin on two properties of `installer-hook.nsi` that are
 * invisible in CI — nothing in the repo builds or runs an NSIS installer on
 * Linux, so a bad edit here ships silently and is only discovered by a user
 * whose settings evaporated during an update.
 *
 * The two properties:
 *
 * 1. **The `$UpdateMode` guard.** Tauri's NSIS template runs the OLD
 *    uninstaller when installing over an existing version (`PageLeaveReinstall`
 *    executes the stored `UninstallString`, with `/UPDATE` appended when the
 *    installer was started with it), and it inserts `NSIS_HOOK_PREUNINSTALL` unconditionally at the top of
 *    `Section Uninstall`. Without the guard, every routine upgrade runs the
 *    full scrub and wipes the user's Cowork registrations, firewall rules, and
 *    start-at-login preference.
 *
 * 2. **`${MAINBINARYNAME}` instead of a hardcoded exe name.** With no
 *    `mainBinaryName` in tauri.conf.json and no `[[bin]]` section, Tauri names
 *    the binary after the Cargo package (`tandem-desktop`). The hook previously
 *    hardcoded `tandem.exe`, which matched no file on disk — one of the two
 *    reasons the scrub had never actually run.
 *
 * WHAT THIS IS NOT: proof the hook works. Only a real Windows install/uninstall
 * /update cycle answers that; it is on the manual QA checklist.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { API_HEALTH, API_SHUTDOWN } from "../../src/shared/api-paths";
import { DEFAULT_BIND_HOST, DEFAULT_MCP_PORT } from "../../src/shared/constants";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const hookPath = path.join(repoRoot, "src-tauri/windows/installer-hook.nsi");
const hook = fs.readFileSync(hookPath, "utf8");

/** The body of the NSIS_HOOK_PREUNINSTALL macro, without surrounding noise. */
function preuninstallBody(source: string): string {
  const start = source.indexOf("!macro NSIS_HOOK_PREUNINSTALL");
  expect(start, "NSIS_HOOK_PREUNINSTALL macro is missing").toBeGreaterThanOrEqual(0);
  const end = source.indexOf("!macroend", start);
  expect(end, "NSIS_HOOK_PREUNINSTALL macro is unterminated").toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("installer-hook.nsi pre-uninstall hook", () => {
  const body = preuninstallBody(hook);

  it("guards the scrub behind $UpdateMode so upgrades don't wipe user state", () => {
    expect(body).toMatch(/\$\{If\}\s+\$UpdateMode\s*<>\s*1/);
  });

  it("runs the scrub inside the guard, not beside it", () => {
    const guardAt = body.search(/\$\{If\}\s+\$UpdateMode/);
    const scrubAt = body.indexOf("--uninstall-scrub");
    const endAt = body.indexOf("${EndIf}", guardAt);
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(scrubAt).toBeGreaterThan(guardAt);
    expect(endAt).toBeGreaterThan(scrubAt);
  });

  it("invokes the real binary name, not a hardcoded one", () => {
    expect(body).toContain("${MAINBINARYNAME}.exe");
    // `tandem.exe` was never a file Tauri produced.
    expect(body).not.toContain('"$INSTDIR\\tandem.exe"');
  });

  it("still runs the scrub inside the signed app binary (no separate exe)", () => {
    // Security invariant: a separate `uninstall_scrub.exe` would be
    // plantable on a PATH search path during uninstall.
    expect(body).toContain("$INSTDIR\\");
    expect(body).not.toMatch(/uninstall_scrub\.exe/);
  });
});

describe("tauri.conf.json assumptions the hook depends on", () => {
  const conf = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "src-tauri/tauri.conf.json"), "utf8"),
  ) as {
    productName?: string;
    bundle?: { windows?: { nsis?: { installMode?: string; installerHooks?: string } } };
  };

  it("keeps the installer hook wired", () => {
    expect(conf.bundle?.windows?.nsis?.installerHooks).toBe("windows/installer-hook.nsi");
  });

  it("leaves installMode unset, so the Run key the scrub deletes is HKCU", () => {
    // Tauri defaults NSIS to currentUser. If this ever becomes "perMachine",
    // `reg delete HKCU\...\Run` in uninstall_scrub.rs deletes the wrong hive
    // and the autostart entry survives uninstall.
    expect(conf.bundle?.windows?.nsis?.installMode).toBeUndefined();
  });

  it("keeps productName aligned with the autostart registration name", () => {
    // `tauri-plugin-autostart` (macOS, Linux) files the registration under
    // `package_info().name`, i.e. productName, and Tandem's own Windows backend
    // (`autostart_win.rs`, #2160) files it under `AUTOSTART_APP_NAME`.
    // `uninstall_scrub.rs` pins the same string; this is the JS-side half of
    // that agreement.
    expect(conf.productName).toBe("Tandem");
  });
});

/**
 * The installer asks Tandem's server to save before anything ends it.
 *
 * Running a downloaded installer over an open Tandem used to lose what was typed
 * since the last autosave. Nothing here runs NSIS, so this pins the shape, on the
 * instructions left once comments are gone, and `breaks` proves that each rule
 * notices its own violation. What the shape does on Windows is the "installer over
 * an open Tandem" row in docs/release-smoke-checklist.md.
 */
function code(source: string): string {
  return source
    .split("\n")
    .map((line) => line.replace(/^\s*[;#].*$/, "").replace(/\s;\s.*$/, ""))
    .filter((line) => line.trim() !== "")
    .join("\n");
}

function block(source: string, open: string, close: string): string {
  const start = source.indexOf(open);
  if (start < 0) return "";
  const end = source.indexOf(close, start);
  return end < 0 ? "" : source.slice(start, end);
}

/** Every rule the hook breaks; empty when it is sound. */
function saveFirstViolations(source: string): string[] {
  const src = code(source);
  const fn = block(src, "!macro TandemSaveAndCloseFunction un", "!macroend");
  const out: string[] = [];
  const rule = (name: string, ok: boolean) => {
    if (!ok) out.push(name);
  };
  const at = (needle: string | RegExp) =>
    typeof needle === "string" ? fn.indexOf(needle) : fn.search(needle);

  // Where it runs.
  // Tauri includes this file before it names its plugin folder, so a plugin call
  // that compiles on the spot stops makensis. A macro body compiles later.
  const functions = block(src, "!macro NSIS_HOOK_PREFINISHPAGE", "!macroend");
  rule(
    "defined for the installer",
    functions.includes('!insertmacro TandemSaveAndCloseFunction ""'),
  );
  rule(
    "defined for the uninstaller",
    functions.includes('!insertmacro TandemSaveAndCloseFunction "un."'),
  );
  const atInclude = src.replace(/^!macro [\s\S]*?^!macroend$/gm, "");
  rule(
    "compiles nothing from a Tauri plugin at include time",
    !/nsis_tauri_utils::|!insertmacro/.test(atInclude),
  );
  const leave = /^!define MUI_PAGE_CUSTOMFUNCTION_LEAVE (\w+)$/m.exec(src)?.[1];
  rule(
    "runs on leaving the Welcome page",
    leave !== undefined &&
      /^\s*Call TandemSaveAndClose$/m.test(block(src, `Function ${leave}`, "FunctionEnd")),
  );
  const pre = block(src, "!macro NSIS_HOOK_PREINSTALL", "!macroend");
  const preCall = pre.search(/^\s*Call TandemSaveAndClose$/m);
  rule("runs in PREINSTALL, before its kill", preCall >= 0 && preCall < pre.indexOf("KillProcess"));
  // By then the old version may be gone, so stopping would leave no Tandem.
  rule(
    "offers no Cancel in PREINSTALL",
    /^\s*StrCpy \$TandemAsk 0\s+Call TandemSaveAndClose$/m.test(pre) && !/\bAbort\b/.test(pre),
  );
  const un = block(src, "!macro NSIS_HOOK_PREUNINSTALL", "!macroend");
  const unCall = un.search(/^\s*Call un\.TandemSaveAndClose$/m);
  rule(
    "runs in PREUNINSTALL, before the update guard",
    unCall >= 0 && unCall < un.search(/\$\{If\}\s+\$UpdateMode/),
  );

  // Whether the app is open. FindProcessCurrentUser answers 0 for found.
  rule(
    "leaves early only when the app is not running",
    /FindProcessCurrentUser "\$\{TANDEM_SHELL_EXE\}"\s+Pop \$0\s+\$\{If\} \$0 <> 0\s+Goto done\s+\$\{EndIf\}/.test(
      fn,
    ),
  );
  rule("leaves early nowhere else but Cancel", (fn.match(/Goto done/g) ?? []).length === 2);

  // The order: find the process, ask it to stop, wait for that process, then kill.
  const post = at("--request POST ${TANDEM_SHUTDOWN_URL}");
  const wait = at("WaitForSingleObject");
  const shell = at('KillProcessCurrentUser "${TANDEM_SHELL_EXE}"');
  const server = at('KillProcessCurrentUser "${TANDEM_SERVER_EXE}"');
  const handle = at("kernel32::OpenProcess");
  rule("opens the process before asking it to stop", handle >= 0 && handle < post);
  rule("waits after asking", post >= 0 && post < wait);
  rule("closes the app after the wait", wait >= 0 && wait < shell);
  rule("closes the app before its server", shell >= 0 && shell < server);
  rule("has one kill of each", (fn.match(/KillProcess/g) ?? []).length === 2);
  rule("never ends the process named by the port", !/TerminateProcess/i.test(fn));

  // After a timeout or a broken connection the server may be saving.
  const skips = [...fn.matchAll(/\$\{(?:If|OrIf)\} \$0 == "([^"]+)"/g)].map((m) => m[1]);
  rule(
    "skips the wait only when saving can't have begun",
    skips.join() === ["0", "error", "7", "22"].join(),
  );

  // How it asks.
  const flags = /^!define TANDEM_CURL_FLAGS '([^']+)'$/m.exec(src)?.[1] ?? "";
  rule(
    "ignores curlrc and proxies, fails on a refusal",
    /^-q .*--fail .*--noproxy "\*"/.test(flags),
  );
  rule("follows no redirect", !/(^|\s)(-L|--location)/.test(flags + fn));
  const calls = fn.match(/nsExec::\w+ .*/g) ?? [];
  rule(
    "bounds every curl call",
    calls.length === 2 && calls.every((c) => /\/TIMEOUT=\d+/.test(c) && /--max-time \d+/.test(c)),
  );
  rule("bounds the wait", /WaitForSingleObject\(p \$TandemServer, i \d+\)/.test(fn));
  rule(
    "runs curl from the system folder only",
    calls.every((c) => c.includes(`'"$TandemCurl" `)) &&
      [...fn.matchAll(/StrCpy \$TandemCurl "([^"]+)"/g)].every((m) =>
        ["$SYSDIR\\curl.exe", "$WINDIR\\Sysnative\\curl.exe"].includes(m[1]),
      ),
  );
  return out;
}

describe("the installer saves before it closes Tandem", () => {
  it("holds every rule", () => {
    expect(saveFirstViolations(hook)).toEqual([]);
  });

  const breaks: [string, string, string | RegExp, string][] = [
    ["a commented-out request", "waits after asking", /nsExec::Exec .*POST/, "; $&"],
    [
      "the check read backwards",
      "leaves early only when the app is not running",
      "$0 <> 0\n        Goto done",
      "$0 = 0\n        Goto done",
    ],
    [
      "no Welcome page call",
      "runs on leaving the Welcome page",
      "!define MUI_PAGE_CUSTOMFUNCTION_LEAVE",
      "; $&",
    ],
    [
      "no PREINSTALL call",
      "runs in PREINSTALL, before its kill",
      /(!macro NSIS_HOOK_PREINSTALL[\s\S]*?)Call TandemSaveAndClose/,
      "$1",
    ],
    [
      "a Cancel after the old version is gone",
      "offers no Cancel in PREINSTALL",
      "StrCpy $TandemAsk 0\n    Call",
      "!insertmacro TandemSetAsk\n    Call",
    ],
    [
      "no PREUNINSTALL call",
      "runs in PREUNINSTALL, before the update guard",
      "Call un.TandemSaveAndClose",
      "",
    ],
    [
      "no wait after a timeout",
      "skips the wait only when saving can't have begun",
      '${OrIf} $0 == "7"',
      '${OrIf} $0 == "7"\n        ${OrIf} $0 == "28"',
    ],
    [
      "the server ended first",
      "closes the app before its server",
      'KillProcessCurrentUser "${TANDEM_SHELL_EXE}"',
      'KillProcessCurrentUser "node-sidecar.exe"',
    ],
    [
      "functions made where the file is included",
      "compiles nothing from a Tauri plugin at include time",
      /!macro NSIS_HOOK_PREFINISHPAGE\n([\s\S]*?)!macroend\n/,
      "$1",
    ],
    ["a bare curl", "runs curl from the system folder only", "$SYSDIR\\curl.exe", "curl.exe"],
    ["an endless request", "bounds every curl call", "--max-time 5 ", ""],
    ["no --fail", "ignores curlrc and proxies, fails on a refusal", "--fail ", ""],
  ];
  it.each(breaks)("notices %s", (_name, rule, find, replacement) => {
    const broken = hook.replace(find, replacement);
    expect(broken, "the fixture changed nothing").not.toBe(hook);
    expect(saveFirstViolations(broken)).toContain(rule);
  });

  it("asks the address and the program the app uses", () => {
    const base = `http://${DEFAULT_BIND_HOST}:${DEFAULT_MCP_PORT}`;
    expect(hook).toContain(`!define TANDEM_HEALTH_URL "${base}${API_HEALTH}"`);
    expect(hook).toContain(`!define TANDEM_SHUTDOWN_URL "${base}${API_SHUTDOWN}"`);
    const cargo = fs.readFileSync(path.join(repoRoot, "src-tauri/Cargo.toml"), "utf8");
    const name = /^\[package\]\s+name = "([^"]+)"/m.exec(cargo)?.[1];
    expect(hook).toContain(`!define TANDEM_SHELL_EXE "${name}.exe"`);
  });
});

/**
 * An upgrade by hand keeps "Start Tandem at login": the old uninstaller, run
 * without `/UPDATE`, removes the entry, and the new installer puts it back.
 */
function loginViolations(source: string): string[] {
  const src = code(source);
  const remember = block(src, "Function TandemRememberLogin", "FunctionEnd");
  const leave = block(src, "Function TandemWelcomeLeave", "FunctionEnd");
  const post = block(src, "!macro NSIS_HOOK_POSTINSTALL", "!macroend");
  const out: string[] = [];
  const rule = (name: string, ok: boolean) => {
    if (!ok) out.push(name);
  };
  rule(
    "looks before any page, for passive runs",
    /^!define MUI_CUSTOMFUNCTION_GUIINIT TandemRememberLogin$/m.test(src),
  );
  rule(
    "looks again once Tandem is closed, while the old version is there",
    /Call TandemSaveAndClose[\s\S]*\$\{If\} \$\{FileExists\} "\$INSTDIR\\\$\{TANDEM_SHELL_EXE\}"\s+Call TandemRememberLogin/.test(
      leave,
    ),
  );
  rule("starts from off", /^\s*StrCpy \$TandemLogin 0$/m.test(remember));
  rule(
    "asks Task Manager's switch, as binary",
    /RegGetValueW\(p 0x80000001, w "\$\{TANDEM_APPROVED_KEY\}".* i 8,/.test(remember) &&
      /\$\{If\} \$0 = 0\s+\$\{AndIf\} \$2 = 0\s+StrCpy \$TandemLogin 1/.test(remember),
  );
  rule(
    "restores only an entry that was on and is gone",
    /^[^\n]*\n\s*\$\{If\} \$TandemLogin = 1[\s\S]*ReadRegStr[^\n]*\n\s*\$\{If\} \$\{Errors\}\s+WriteRegStr/.test(
      post,
    ) && (src.match(/WriteReg/g) ?? []).length === 1,
  );
  return out;
}

describe("an upgrade by hand keeps start-at-login", () => {
  it("holds every rule", () => {
    expect(loginViolations(hook)).toEqual([]);
  });

  it.each<[string, string | RegExp, string]>([
    ["looks before any page, for passive runs", "!define MUI_CUSTOMFUNCTION_GUIINIT", "; $&"],
    [
      "looks again once Tandem is closed, while the old version is there",
      '${If} ${FileExists} "$INSTDIR\\${TANDEM_SHELL_EXE}"',
      "${If} 1 = 1",
    ],
    ["starts from off", "StrCpy $TandemLogin 0", "StrCpy $TandemLogin 1"],
    ["asks Task Manager's switch, as binary", "${AndIf} $2 = 0", "${OrIf} $2 = 0"],
    ["restores only an entry that was on and is gone", "${If} $TandemLogin = 1", "${If} 1 = 1"],
  ])("notices when it no longer %s", (rule, find, replacement) => {
    const broken = hook.replace(find, () => replacement.replace("$&", String(find)));
    expect(broken, "the fixture changed nothing").not.toBe(hook);
    expect(loginViolations(broken)).toContain(rule);
  });

  it("names the entry the app names", () => {
    const rust = (file: string) =>
      fs.readFileSync(path.join(repoRoot, "src-tauri/src", file), "utf8");
    const value = (file: string, name: string) =>
      new RegExp(`const ${name}: &str\\s*=\\s*r?"([^"]+)"`).exec(rust(file))?.[1];
    for (const [define, file, name] of [
      ["TANDEM_RUN_KEY", "autostart.rs", "WIN_RUN_SUBKEY"],
      ["TANDEM_APPROVED_KEY", "autostart.rs", "WIN_STARTUP_APPROVED_SUBKEY"],
      ["TANDEM_LOGIN_FLAG", "autostart.rs", "AUTOSTART_FLAG"],
      ["TANDEM_RUN_NAME", "uninstall_scrub.rs", "AUTOSTART_APP_NAME"],
    ]) {
      const expected = value(file, name);
      expect(expected, name).toBeTruthy();
      expect(hook).toContain(`!define ${define} "${expected}"`);
    }
  });
});
