/**
 * Drift guard for the npx bridge version pin.
 *
 * The `tandem` MCP bridge is launched via `npx -y tandem-editor@<version> mcp-stdio`.
 * Pinning an EXACT version is what forces `npm exec` past a stale global
 * `tandem-editor` (the root cause of the "Server disconnected" / "Could not
 * attach to MCP server tandem" failure). These surfaces hardcode that version and
 * WILL silently rot if left unguarded:
 *   - `.claude-plugin/plugin.json` — static JSON shipped from this repo to the
 *     marketplace (its own top-level `version` field was already 5 minors stale).
 *   - `src-tauri/Cargo.toml` — the Cowork installer pins via `env!("CARGO_PKG_VERSION")`,
 *     which is only correct while the Rust crate version equals the npm version.
 *   - `src-tauri/tauri.conf.json` — drives the desktop bundle artifact names
 *     (`Tandem_<version>_x64.dmg`, …). A stale value here builds
 *     correctly-coded installers under the WRONG version. It used to also
 *     mis-*target* the release, via the tauri-action `__VERSION__`
 *     substitution — that is how v0.15.0's 0.14.3-named artifacts clobbered
 *     the published v0.14.3 release. `tauri-release.yml` no longer works that
 *     way: the release is targeted by the pushed git tag, and its
 *     `create-release` job fails the build outright when the tag and this file
 *     disagree. So the wrong-release failure mode is gone; the wrong-*name*
 *     one is what this assertion still guards, and this surface has no
 *     CARGO_PKG_VERSION-style derivation, so it silently rots.
 *
 *   - `server.json` — the official MCP Registry entry `mcp-publisher publish`
 *     sends at release time. Both its own `version` and the npm package's
 *     `version` are exact, and the registry refuses a version it already has,
 *     so a stale value fails the publish or lists the wrong package. Its `name`
 *     must equal package.json's `mcpName`: the registry proves ownership by
 *     reading `mcpName` from the published npm package. Its stdio launch is
 *     another hand-written copy of the npx tuple, so its subcommand is pinned
 *     to `src/shared/integrations/npx-entry-spec.ts`.
 *
 *   - `.claude-plugin/marketplace.json` — the plugin entry's `source`: the
 *     release tag, or that release's plugin zip (`scripts/plugin-archive.mjs`),
 *     that the marketplace installs. With neither the
 *     plugin installs from the default branch, which under the licensor's
 *     2026-10-09 decision (A7: a version of the Licensed Work is a published
 *     release) is a copy that belongs to no version. This surface is the one exception to
 *     "matches package.json": see its test below for why it may lag by one.
 *
 * This test fails CI the moment any of them diverges from package.json
 * (the marketplace ref aside, which may trail it by one release).
 * (`src/server/integrations/apply.ts` build-injects the version from package.json
 * via tsup defines, so it cannot drift and needs no assertion here.)
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pinnedVersion as marketplaceVersion } from "../../scripts/plugin-archive.mjs";
import { TANDEM_STDIO_NPX_ARGS } from "../../src/shared/integrations/npx-entry-spec.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = join(__dirname, "../..");

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
  name: string;
  version: string;
  mcpName?: string;
};
const expected = pkg.version;

const plugin = JSON.parse(readFileSync(join(repoRoot, ".claude-plugin/plugin.json"), "utf8")) as {
  name: string;
  version: string;
  mcpServers: Record<string, { command?: string; args?: string[] }>;
};

const cargoToml = readFileSync(join(repoRoot, "src-tauri/Cargo.toml"), "utf8");

const tauriConf = JSON.parse(readFileSync(join(repoRoot, "src-tauri/tauri.conf.json"), "utf8")) as {
  version: string;
};

const serverJson = JSON.parse(readFileSync(join(repoRoot, "server.json"), "utf8")) as {
  name: string;
  version: string;
  packages?: Array<{
    registryType?: string;
    identifier?: string;
    version?: string;
    transport?: { type?: string };
    packageArguments?: Array<{ type?: string; value?: string }>;
  }>;
};

const marketplace = JSON.parse(
  readFileSync(join(repoRoot, ".claude-plugin/marketplace.json"), "utf8"),
) as { plugins: Array<{ name: string; source?: unknown }> };

/** Every `## [x.y.z]` release heading in CHANGELOG.md, newest first. */
const changelogVersions = [
  ...readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8").matchAll(/^## \[(\d[^\]]*)\]/gm),
].map((m) => m[1]);

/**
 * Releases withdrawn under docs/bad-release-runbook.md. One entry per release
 * whose `latest` pointer was moved back: it is never a valid marketplace ref,
 * and "the previous stable release" skips it, so while the fix release is cut
 * the ref can stay on the last good release. Add the entry in the same PR that
 * points the ref back (runbook step 3). Entries stay: the release stays
 * withdrawn, and an entry older than the window the marketplace test looks at
 * changes nothing.
 */
const WITHDRAWN_RELEASES: ReadonlyArray<{ version: string; issue: string; reason: string }> = [];

/**
 * The versions the marketplace ref may name: package.json's own, or the newest
 * stable release before it in CHANGELOG.md that was not withdrawn. Withdrawn
 * versions are never allowed, even as package.json's version.
 */
function allowedRefVersions(
  changelog: readonly string[],
  current: string,
  withdrawn: ReadonlySet<string>,
): string[] {
  const at = changelog.indexOf(current);
  const previousStable = changelog.slice(at + 1).find((v) => !v.includes("-") && !withdrawn.has(v));
  return [current, previousStable].filter(
    (v): v is string => v !== undefined && !v.includes("-") && !withdrawn.has(v),
  );
}

/** Pull the version from the first `[package]` table in Cargo.toml. */
function cargoPackageVersion(toml: string): string {
  const pkgSection = toml.split(/^\[/m).find((s) => s.startsWith("package]"));
  const m = pkgSection?.match(/^\s*version\s*=\s*"([^"]+)"/m);
  return m?.[1] ?? "";
}

/** Extract the `tandem-editor@<version>` pin from an `npx -y <spec> <cmd>` args array. */
function pinnedVersion(args: string[] | undefined): string | undefined {
  const spec = args?.find((a) => a.startsWith("tandem-editor@"));
  return spec?.slice("tandem-editor@".length);
}

describe("plugin/version pin drift guard", () => {
  it("plugin.json top-level version matches package.json", () => {
    expect(plugin.version).toBe(expected);
  });

  it("src-tauri/Cargo.toml [package] version matches package.json", () => {
    // The Cowork installer pins tandem-editor via env!("CARGO_PKG_VERSION"),
    // so a divergent crate version would pin the WRONG npm package version.
    expect(cargoPackageVersion(cargoToml)).toBe(expected);
  });

  it("src-tauri/tauri.conf.json version matches package.json", () => {
    // Drives desktop artifact names. A stale value ships mis-versioned
    // installers; the release it lands ON is now the pushed git tag, and
    // tauri-release.yml's create-release job refuses to build when the two
    // disagree.
    expect(tauriConf.version).toBe(expected);
  });

  it("server.json (MCP Registry) versions match package.json", () => {
    // Strict equality on the top-level version too. The registry also allows a
    // metadata-only republish under a prerelease server version such as
    // `1.2.3-1` over package `1.2.3`; this guard gives that up on purpose, so a
    // release bump can never leave the entry naming the previous package.
    expect(serverJson.version).toBe(expected);
    const npmEntries = (serverJson.packages ?? []).filter(
      (p) => p.registryType === "npm" && p.identifier === pkg.name,
    );
    expect(npmEntries.length, `server.json must list the ${pkg.name} npm package`).toBe(1);
    expect(npmEntries[0]?.version).toBe(expected);
  });

  it("server.json name matches package.json mcpName", () => {
    // The registry reads `mcpName` from the published npm package and refuses
    // the publish unless it equals server.json's `name`.
    expect(pkg.mcpName ?? "", "package.json must set mcpName to io.github.<owner>/<name>").toMatch(
      /^io\.github\.[^/]+\/.+$/,
    );
    expect(serverJson.name).toBe(pkg.mcpName);
  });

  it("server.json launches the same stdio bridge as the npx tuple", () => {
    // A registry client runs `npx <identifier>@<version> <packageArguments>`, so
    // this entry is one more hand-written copy of the launch. Pinning its
    // subcommand to npx-entry-spec.ts means a rename can't leave the registry
    // launching a subcommand that no longer exists.
    const npmEntry = (serverJson.packages ?? []).find(
      (p) => p.registryType === "npm" && p.identifier === pkg.name,
    );
    expect(npmEntry?.transport).toEqual({ type: "stdio" });
    expect(npmEntry?.packageArguments).toEqual([
      { type: "positional", value: TANDEM_STDIO_NPX_ARGS[TANDEM_STDIO_NPX_ARGS.length - 1] },
    ]);
  });

  it("every plugin.json npx tandem-editor entry pins the package.json version", () => {
    const npxEntries = Object.entries(plugin.mcpServers).filter(
      ([, e]) => e.command === "npx" && e.args?.some((a) => a.startsWith("tandem-editor")),
    );
    // Guards against the pin being dropped back to a bare `tandem-editor`.
    expect(npxEntries.length).toBeGreaterThan(0);
    for (const [name, entry] of npxEntries) {
      expect(pinnedVersion(entry.args), `${name} must pin tandem-editor@${expected}`).toBe(
        expected,
      );
    }
  });

  it("marketplace.json pins the plugin to a published stable release tag, at most one release behind", () => {
    // Not equality with package.json, on purpose. The ref must never name a
    // tag that does not exist yet, and the tag is cut from master AFTER the
    // version-bump PR merges, so the bump PR has to leave the ref on the
    // previous release. The release skill bumps it in a follow-up once the
    // new release is published and on npm (the zip is made from npm, and the tagged plugin.json pins
    // `npx tandem-editor@<that version>`, so an earlier ref bump would ship a
    // plugin whose MCP server cannot be fetched). Tightening this to equality
    // would turn every release-bump PR red.
    //
    // What this CAN guard: the ref is present (a dropped ref silently goes back
    // to installing from the default branch), it is a `v<x.y.z>` tag with no
    // prerelease suffix (plugin users stay on stable, like `releases/latest`),
    // and it lags package.json by at most one stable release, so a forgotten
    // follow-up fails CI at the next bump. What it CANNOT guard: that the tag
    // exists. CI's checkout is depth-1 and tagless, so the CHANGELOG heading
    // stands in for "this version was released".
    const entry = marketplace.plugins.find((p) => p.name === plugin.name);
    const refVersion = marketplaceVersion(entry?.source);
    expect(
      refVersion,
      "marketplace.json must name a stable v<x.y.z> tag, or that release's zip and its sha256",
    ).toBeDefined();

    const current = changelogVersions.indexOf(expected);
    expect(current, `CHANGELOG.md has no ## [${expected}] heading`).toBeGreaterThanOrEqual(0);
    const withdrawn = new Set(WITHDRAWN_RELEASES.map((r) => r.version));
    expect(allowedRefVersions(changelogVersions, expected, withdrawn)).toContain(refVersion);
  });

  it("every withdrawn release names a CHANGELOG version and a tracked issue", () => {
    for (const r of WITHDRAWN_RELEASES) {
      expect(changelogVersions, `withdrawn ${r.version} has no ## [x.y.z] heading`).toContain(
        r.version,
      );
      expect(r.issue, `withdrawn ${r.version} must name its issue as #<n>`).toMatch(/^#\d+$/);
      expect(r.reason.trim(), `withdrawn ${r.version} must give a reason`).not.toBe("");
    }
  });

  it("marketplace.json never pins the plugin to a withdrawn release", () => {
    // The runbook's "don't point the ref at vBAD", enforced.
    const source = marketplace.plugins.find((p) => p.name === plugin.name)?.source;
    expect(WITHDRAWN_RELEASES.map((r) => r.version)).not.toContain(marketplaceVersion(source));
  });

  it("a withdrawn previous release lets the ref stay on the one before it (positive control)", () => {
    const changelog = ["1.2.1", "1.2.0", "1.2.0-rc.1", "1.1.0"];
    expect(allowedRefVersions(changelog, "1.2.1", new Set())).toEqual(["1.2.1", "1.2.0"]);
    expect(allowedRefVersions(changelog, "1.2.1", new Set(["1.2.0"]))).toEqual(["1.2.1", "1.1.0"]);
    expect(allowedRefVersions(changelog, "1.2.0", new Set(["1.2.0"]))).toEqual(["1.1.0"]);
  });
});
