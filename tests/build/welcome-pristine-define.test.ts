import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Settings > Replay tutorial restores the welcome text Tandem shipped (#2605).
 * In an npm install the file it opens IS the package's own copy, so once the
 * user has edited it nothing pristine is left on disk: the text has to be in
 * the bundle. Without the define, `pristineWelcomeText()` falls back to that
 * same file and "restores" the user's edit, reporting success. Every unit test
 * runs without the define, so only this file would notice it being dropped.
 */

type Entry = { outDir?: string; define?: Record<string, string> };
// Imported by URL, like docx-define-wiring: a static import pulls tsup.config.ts
// into the tests' typecheck program.
const REPO = join(import.meta.dirname, "..", "..");
const tsupConfig: unknown = (await import(pathToFileURL(join(REPO, "tsup.config.ts")).href))
  .default;
const entries = (Array.isArray(tsupConfig) ? tsupConfig : [tsupConfig]) as Entry[];

describe("__WELCOME_PRISTINE__ (#2605)", () => {
  it("the server bundle carries sample/welcome.md, LF and without a BOM", () => {
    const server = entries.find((e) => e.outDir === "dist/server");
    expect(server, "no tsup entry writes dist/server").toBeDefined();
    // Positive anchor: the entry that carries the licence define too.
    expect(server?.define).toHaveProperty("__LICENSE_GATE_ENABLED__");
    const raw = server?.define?.__WELCOME_PRISTINE__;
    expect(raw, "the define is missing").toBeDefined();
    const text = JSON.parse(raw!) as string;
    expect(text).toBe(
      readFileSync(join(REPO, "sample", "welcome.md"), "utf8").replace(/\r\n/g, "\n"),
    );
    expect(text).not.toContain("\r");
    expect(text.startsWith("\uFEFF")).toBe(false);
  });

  it("only the replay route imports welcome-pristine, so no define-less bundle reaches it", () => {
    const importers: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (
          /\.(ts|svelte)$/.test(name) &&
          /welcome-pristine\.js["']/.test(readFileSync(full, "utf8"))
        )
          importers.push(relative(REPO, full).replace(/\\/g, "/"));
      }
    };
    walk(join(REPO, "src"));
    expect(importers).toEqual(["src/server/mcp/routes/replay-tutorial.ts"]);
  });
});
