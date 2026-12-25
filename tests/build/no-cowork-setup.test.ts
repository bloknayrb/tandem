/**
 * Tandem's Cowork setup was removed. This fails if any part of it comes back
 * without that decision being reopened (docs/decisions.md, "Tandem's Cowork
 * setup is removed").
 *
 * What stays is the cleanup an uninstall runs, because an install that once had
 * the setup on can still hold plugin entries (auth token included), a firewall
 * rule and `cowork-meta.json`. So the Rust side is held to removing only, and to
 * still removing all of it. The scans read code with comments and test modules
 * stripped; they match by name, so a setup rewritten under other names is caught
 * only by the lock-writer and netsh checks.
 */

import { describe, expect, it } from "vitest";
import { matchRustBrace, rustSources } from "../docs/rust-sources.js";
import { SRC_FILES } from "../helpers/src-tree.js";

const RUST = rustSources();

function rust(rel: string): string {
  const file = RUST.find((s) => s.rel === `src-tauri/src/${rel}`);
  expect(file, `${rel} not found`).toBeDefined();
  return file?.code ?? "";
}

function body(source: string, name: string): string {
  const at = new RegExp(`\\bfn ${name}\\s*(?:<[^>]*>)?\\(`).exec(source);
  expect(at, `fn ${name} not found`).not.toBeNull();
  const open = source.indexOf("{", at?.index ?? 0);
  return source.slice(open, matchRustBrace(source, open) + 1);
}

describe("the Cowork setup stays removed", () => {
  it("the desktop app has no cowork command", () => {
    const commands = RUST.flatMap((s) =>
      [...s.code.matchAll(/#\[tauri::command[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*[^{;]*?\bfn (\w+)/g)].map(
        (m) => m[1],
      ),
    );
    expect(commands, "positive control").toContain("show_context_menu");
    expect(commands.filter((c) => /cowork|vethernet/i.test(c))).toEqual([]);
  });

  it("the client names no cowork command, component or setting", () => {
    const client = [...SRC_FILES].filter(([rel]) => rel.includes("client/"));
    expect(client.length, "positive control").toBeGreaterThan(100);
    expect(client.filter(([, text]) => /cowork/i.test(text)).map(([rel]) => rel)).toEqual([]);
  });
});

describe("what is left of it only removes", () => {
  it("the locked JSON writer has one caller, the uninstall", () => {
    const callers = RUST.flatMap((s) =>
      [...s.code.matchAll(/(?<!fn )\bwith_locked_json(?:::<[^;{]*?>)?\s*\(([^)]*)\)/g)].map((m) => [
        s.rel,
        m[1],
      ]),
    );
    expect(callers).toEqual([["src-tauri/src/cowork_cleanup.rs", "&path, remove"]]);
    const aliased = RUST.filter((s) => /\bwith_locked_json\s+as\s/.test(s.code));
    expect(aliased.map((s) => s.rel)).toEqual([]);
  });

  it("the uninstall passes it exactly the three remove functions", () => {
    const uninstall = body(rust("cowork_cleanup.rs"), "uninstall_tandem_plugin_from_workspace");
    const passed = [...uninstall.matchAll(/remove_from\("([^"]+)", (\w+)\)/g)].map((m) => [
      m[1],
      m[2],
    ]);
    expect(passed).toEqual([
      ["installed_plugins.json", "remove_installed_plugins"],
      ["known_marketplaces.json", "remove_known_marketplaces"],
      ["cowork_settings.json", "remove_cowork_settings"],
    ]);
    for (const [, fn] of passed) {
      const text = body(rust("cowork_cleanup.rs"), fn);
      expect(text, `${fn} must not add anything`).not.toMatch(
        /\.(insert|push|extend|append|entry|or_insert\w*)\(|\]\s*=(?!=)|\*\w+\s*=(?!=)|\bjson!/,
      );
    }
  });

  it("no other module touches the registry files or the firewall", () => {
    const naming = (pattern: RegExp) =>
      RUST.filter((s) => pattern.test(s.code))
        .map((s) => s.rel.replace("src-tauri/src/", ""))
        .sort();
    expect(naming(/"(?:installed_plugins|known_marketplaces|cowork_settings)\.json"/)).toEqual([
      "cowork_atomic_json.rs",
      "cowork_cleanup.rs",
    ]);
    expect(naming(/netsh\.exe|advfirewall|NetFirewallRule/i)).toEqual(["firewall.rs"]);
    expect(rust("cowork_cleanup.rs"), "every write goes through the lock").not.toMatch(
      /\bfs::|\bFile::|\bOpenOptions\b/,
    );
    const spawns = [...rust("firewall.rs").matchAll(/\bCommand::new\(/g)];
    expect(spawns, "one spawn, inside run_netsh").toHaveLength(1);
    expect(body(rust("firewall.rs"), "run_netsh")).toContain("Command::new(");
  });

  it("every netsh call deletes a rule, with each argument passed separately", () => {
    const firewall = rust("firewall.rs");
    const calls = [...firewall.matchAll(/(?<!fn )\brun_netsh\(&\[([\s\S]*?)\]\)/g)].map((m) =>
      m[1]
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean),
    );
    expect(calls).toHaveLength([...firewall.matchAll(/(?<!fn )\brun_netsh\(/g)].length);
    expect(calls).toEqual(
      ["RULE_NAME_PREFIX", "RULE_NAME_DENY"].map((rule) => [
        '"advfirewall"',
        '"firewall"',
        '"delete"',
        '"rule"',
        `&format!("name={${rule}}")`,
      ]),
    );
  });
});

describe("the uninstall cleanup is still whole", () => {
  it("the app still runs the scrub when the uninstaller asks for it", () => {
    expect(rust("lib.rs")).toMatch(
      /if uninstall_scrub::is_uninstall_scrub\(&args\) \{\s*std::process::exit\(uninstall_scrub::run_uninstall_scrub\(\)\);/,
    );
  });

  it("the scrub runs every step", () => {
    const scrub = body(rust("uninstall_scrub.rs"), "run_uninstall_scrub");
    const steps = [
      "remove_autostart_registration()",
      "find_cowork_workspaces_with_stats()",
      "uninstall_tandem_plugin_from_workspace(ws)",
      "sweep_orphaned_temps(ws)",
      "remove_cowork_rules()",
      "remove_meta_file()",
    ].map((step) => [step, scrub.indexOf(step)] as const);
    expect(steps.filter(([, at]) => at < 0).map(([step]) => step)).toEqual([]);
    expect(steps.map(([, at]) => at)).toEqual(steps.map(([, at]) => at).sort((a, b) => a - b));
  });

  it.each(["uninstall_tandem_plugin_from_workspace", "sweep_orphaned_temps"])(
    "%s re-validates the workspace path before any file I/O (#433)",
    (name) => {
      const text = body(rust("cowork_cleanup.rs"), name);
      const guard = text.indexOf("revalidate_resolved_path(");
      expect(guard, `${name} never calls revalidate_resolved_path`).toBeGreaterThanOrEqual(0);
      const io = [
        "with_locked_json(",
        "sweep_orphaned_temps_in(",
        "plugin_file_exists(",
        "fs::",
        "probe(",
      ]
        .map((t) => text.indexOf(t))
        .filter((i) => i >= 0);
      expect(io.length, "no file I/O found, so this check would be vacuous").toBeGreaterThan(0);
      expect(guard).toBeLessThan(Math.min(...io));
    },
  );
});
