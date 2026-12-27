import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PMD_EDIT_HARNESS_ENV, pmdEditEngines } from "../../src/server/file-io/pmd-edit-engines.js";
import { offeredEngines } from "../../src/server/file-io/pmd-fonts-offered.js";
import { E2E_HARNESS_ARGV_FLAG } from "../../src/server/models/dev-allowance-build.js";
import { PMD_EDIT_ON_PAGES } from "../../src/shared/pmd/edit-on-pages.js";

const off = { chromium: false, msedge: false, webkit: false };
const argv = ["node", "server.js", E2E_HARNESS_ARGV_FLAG];

describe("pmdEditEngines (ADR-063 rule 7's test-only switch)", () => {
  it("lights the named engine only with the harness argument AND the variable", () => {
    const env = { [PMD_EDIT_HARNESS_ENV]: "chromium" };
    expect(pmdEditEngines(argv, env, off)).toEqual({ ...off, chromium: true });
    expect(pmdEditEngines(["node", "server.js"], env, off)).toEqual(off);
    expect(pmdEditEngines(argv, {}, off)).toEqual(off);
  });

  it("ignores a name that is not an engine, and inherited keys", () => {
    for (const name of ["", "Chromium", "firefox", "toString", "__proto__", "chromium "])
      expect(pmdEditEngines(argv, { [PMD_EDIT_HARNESS_ENV]: name }, off)).toEqual(off);
  });

  it("needs the argument as its own element, not a prefix or a value", () => {
    const env = { [PMD_EDIT_HARNESS_ENV]: "msedge" };
    expect(pmdEditEngines(["node", `${E2E_HARNESS_ARGV_FLAG}=1`], env, off)).toEqual(off);
    expect(pmdEditEngines(["node", `x${E2E_HARNESS_ARGV_FLAG}`], env, off)).toEqual(off);
  });

  it("is dark in this run, which has neither", () => {
    expect(pmdEditEngines()).toEqual(PMD_EDIT_ON_PAGES);
    expect(offeredEngines()).toEqual([]);
  });

  it("offers the sidecar's own engine alone, and every lit one elsewhere", () => {
    const lit = { chromium: true, msedge: true, webkit: false };
    expect(offeredEngines(lit, false)).toEqual(["chromium", "msedge"]);
    expect(offeredEngines(lit, true, "win32")).toEqual(["msedge"]);
    expect(offeredEngines(lit, true, "darwin")).toEqual([]);
    expect(offeredEngines(lit, true, "linux")).toEqual([]);
  });
});

/** Every `.ts`/`.mjs`/`.svelte` under `dir`. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(ts|mjs|svelte)$/.test(n) ? [p] : [];
  });
}

describe("pmd edit harness wiring", () => {
  it("only pmd-edit-engines.ts reads the variable in src", () => {
    const readers = files("src").filter((f) =>
      readFileSync(f, "utf8").includes(PMD_EDIT_HARNESS_ENV),
    );
    expect(readers).toEqual([join("src", "server", "file-io", "pmd-edit-engines.ts")]);
  });

  it("the shipped client never names the variable or the argument", () => {
    for (const f of files(join("src", "client"))) {
      const s = readFileSync(f, "utf8");
      expect(s.includes(PMD_EDIT_HARNESS_ENV), f).toBe(false);
      expect(s.includes(E2E_HARNESS_ARGV_FLAG), f).toBe(false);
    }
  });

  it("every server reader of the engines goes through pmdEditEngines", () => {
    // Any import of the flag module, named or namespace: only the switch takes
    // the constant, and pmd-fonts-offered.ts takes only the type and the
    // pure helper, to which it always passes the switch's answer.
    const importers = files(join("src", "server")).filter((f) =>
      /from\s+["'][./]*shared\/pmd\/edit-on-pages\.js["']/.test(readFileSync(f, "utf8")),
    );
    expect(importers.sort()).toEqual([
      join("src", "server", "file-io", "pmd-edit-engines.ts"),
      join("src", "server", "file-io", "pmd-fonts-offered.ts"),
    ]);
    const offered = readFileSync(join("src", "server", "file-io", "pmd-fonts-offered.ts"), "utf8");
    expect(offered).not.toMatch(/\bPMD_EDIT_ON_PAGES\b/);
    expect(offered).not.toMatch(/editOnPagesAnywhere\(\)/);
  });
});
