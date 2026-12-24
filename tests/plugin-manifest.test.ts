import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pinnedVersion } from "../scripts/plugin-archive.mjs";
import { CLAUDE_PLUGIN_INSTALL_COMMANDS } from "../src/shared/constants.js";

// Guards against the published Claude Code plugin manifest drifting out of
// sync with the npm package — historically `plugin.json` was left at 0.8.0
// while the package shipped 0.14.x. There is no automated version-bump step
// (releases are manual `chore(release)` commits), so this test is the
// enforcement: bump `package.json` and `.claude-plugin/plugin.json` together
// or CI fails here.

function readJson(relPath: string): Record<string, unknown> {
  const url = new URL(relPath, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Record<string, unknown>;
}

function readText(relPath: string): string {
  return readFileSync(new URL(relPath, import.meta.url), "utf8");
}

const pkg = readJson("../package.json");
const plugin = readJson("../.claude-plugin/plugin.json");
const marketplace = readJson("../.claude-plugin/marketplace.json");

describe("published Claude Code plugin manifest", () => {
  it("plugin.json version tracks package.json version", () => {
    expect(plugin.version).toBe(pkg.version);
  });

  it("declares the host MCP servers over loopback (correct for Claude Code on the host)", () => {
    // The host marketplace plugin connects over loopback with no auth token —
    // that is correct here. The Cowork VM path is configured separately by the
    // Rust installer with host.docker.internal + a per-machine token, which a
    // published manifest cannot carry. Do not "fix" this URL to a VM address.
    const servers = plugin.mcpServers as Record<
      string,
      { command?: string; args?: string[]; env?: Record<string, string> }
    >;
    // Both servers must use npx here: an install from a git tag has no dist/.
    // The zip's copy of this file uses node (tests/plugin/plugin-archive.test.ts).
    expect(servers.tandem.command).toBe("npx");
    expect(servers["tandem-channel"].command).toBe("npx");
    // Both servers must point at loopback — do NOT "fix" these to a VM address.
    // The Cowork VM path is written separately by the Rust installer with
    // host.docker.internal + a per-machine token that a published manifest
    // cannot carry.
    expect(servers.tandem.env?.TANDEM_URL).toBe("http://127.0.0.1:3479");
    expect(servers["tandem-channel"].env?.TANDEM_URL).toBe("http://127.0.0.1:3479");
    // The npx spec is pinned to this exact package version (not bare, not
    // @latest) so `npm exec` can't be shadowed by a stale global `tandem-editor`
    // predating a subcommand — see tests/plugin/plugin-version-pin.test.ts for
    // the dedicated drift guard. Derive the expected value from pkg.version
    // rather than hardcoding it, so a release bump doesn't rot this assertion.
    const version = pkg.version as string;
    expect(servers.tandem.args).toEqual(["-y", `tandem-editor@${version}`, "mcp-stdio"]);
    expect(servers["tandem-channel"].args).toEqual(["-y", `tandem-editor@${version}`, "channel"]);
  });

  it("marketplace install identity is tandem@tandem-editor from bloknayrb/tandem", () => {
    // `claude plugin install <plugin>@<marketplace>` → plugin name `tandem`,
    // marketplace name `tandem-editor`. Marketplaces
    // already added as `bloknayrb/tandem` resolve through that repository, so
    // the source must stay in it. Pin all three.
    expect(marketplace.name).toBe("tandem-editor");
    expect(plugin.name).toBe("tandem");
    const plugins = marketplace.plugins as Array<{ name: string; source?: unknown }>;
    const tandem = plugins.find((p) => p.name === "tandem");
    expect(tandem).toBeDefined();
    // A release tag, or the zip on one (scripts/plugin-archive.mjs). Which
    // version it names is guarded in tests/plugin/plugin-version-pin.test.ts.
    expect(pinnedVersion(tandem?.source)).toBeDefined();
    const { source } = tandem?.source as { source: string };
    expect(tandem?.source).toEqual(
      source === "github"
        ? { source, repo: "bloknayrb/tandem", ref: expect.any(String) }
        : { source: "archive", url: expect.any(String), sha256: expect.any(String) },
    );
  });

  it("the shared install commands spell the identities the manifests declare", () => {
    // #1390: `tandem setup` and the desktop wizard both print these for the
    // user to run (see `CLAUDE_PLUGIN_INSTALL_COMMANDS` for why Tandem shows
    // them rather than running them). Nothing executes them here, so a wrong
    // slug is a dead end the user has to debug rather than an error Tandem can
    // catch at runtime. Derived from the manifests rather than transcribed, so
    // renaming the plugin fails here instead of shipping two surfaces that
    // confidently say the old name.
    // The file's address rather than `owner/repo`, which needs git.
    const raw = (plugin.repository as string).replace(
      "https://github.com/",
      "https://raw.githubusercontent.com/",
    );
    expect(CLAUDE_PLUGIN_INSTALL_COMMANDS).toEqual([
      `claude plugin marketplace add ${raw}/master/.claude-plugin/marketplace.json`,
      `claude plugin install ${plugin.name}@${marketplace.name}`,
    ]);
  });

  it("wakes Claude with the hooks module, and starts no monitor", () => {
    // #2015: the module replaced two `npx ... monitor` entries. Both at once
    // would wake a session twice for one event.
    expect(plugin).not.toHaveProperty("experimental");
    expect(plugin).not.toHaveProperty("monitors");
    // Claude Code finds hooks/hooks.json by itself, and reads `types` only for
    // the values the module keeps.
    expect(readJson("../hooks/hooks.json")).toEqual({ modules: ["./tandem-wake.js"] });
    expect(plugin.types).toBe("./hooks/tandem-wake.d.ts");
    expect(readText("../hooks/tandem-wake.d.ts")).toContain("PluginState");
    // npm is where the plugin's zip is made from (scripts/plugin-archive.mjs).
    expect(pkg.files).toContain("hooks/");
  });

  it("the module listens where the plugin's server connects", () => {
    const servers = plugin.mcpServers as Record<string, { env?: { TANDEM_URL?: string } }>;
    expect(readText("../hooks/tandem-wake.js")).toContain(
      `const WAKE_URL = "${servers.tandem.env?.TANDEM_URL}/api/events?filter=wake";`,
    );
  });

  it("the README #cowork anchor the dialogs link to exists", () => {
    // CoworkSettings, CoworkOnboardingStep and CoworkAdminDeclinedModal all link
    // to `${TANDEM_REPO_URL}#cowork`. GitHub derives that anchor from a heading
    // whose text is exactly "Cowork" — guard it so a future README rename
    // doesn't silently break every "Learn more" link.
    const readme = readText("../README.md");
    expect(readme).toMatch(/^#{1,6} Cowork$/m);
  });
});
