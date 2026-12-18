/**
 * The desktop bundle's ESM module-type marker (#2763).
 *
 * tsup emits the sidecar bundles (`dist/server`, including the Markdown parse
 * worker, `dist/channel`, `dist/stdio-bridge`) as ESM in `.js` files, and Node
 * takes a `.js` file's module type from the nearest `package.json` above it.
 * The npm install has the package root's `"type": "module"`; the desktop
 * resource directory had none, so Node walked on past the install folder and
 * used whatever it found: a typeless `~/package.json` costs a reparse and a
 * warning in `tandem.log`, and a `"type": "commonjs"` one stops the bundles
 * loading at all. The fix ships `src-tauri/resources/dist-package.json` as the
 * resource `dist/package.json`, which ends the walk inside the install folder.
 * `src/server/integrations/bridge-copy.ts` does the same for its bridge copy.
 *
 * What this pins: the marker is in the resource map with the right content,
 * every Node-loaded dist folder the bundle ships sits beneath it, nothing in
 * the map shadows it, and (by running Node) that the marker really overrides a
 * `commonjs` ancestor, with a negative control so the proof can fail.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const SRC_TAURI = join(ROOT, "src-tauri");
const MARKER_TARGET = "dist/package.json";

const resources = (
  JSON.parse(readFileSync(join(SRC_TAURI, "tauri.conf.json"), "utf8")) as {
    bundle: { resources: Record<string, string> };
  }
).bundle.resources;

const markerSources = Object.entries(resources)
  .filter(([, target]) => target === MARKER_TARGET)
  .map(([source]) => source);

describe("desktop ESM module-type marker (#2763)", () => {
  it("ships exactly one dist/package.json, a tracked file declaring only type: module", () => {
    expect(markerSources).toHaveLength(1);
    // Resource keys resolve against src-tauri/, like tauri_build does.
    const marker = JSON.parse(readFileSync(resolve(SRC_TAURI, markerSources[0]), "utf8"));
    // Only `type`: a `name`, `exports` or `imports` would give the bundles a
    // package scope with resolution side effects; `type` alone sets module type.
    expect(marker).toEqual({ type: "module" });
  });

  it("puts every Node-loaded dist folder the bundle ships beneath the marker", () => {
    // Directory resources sourced from the build output. dist/client is the
    // browser-served editor, never loaded by Node, so it may live anywhere.
    const distFolders = Object.entries(resources).filter(
      ([source, target]) =>
        source.startsWith("../dist/") && target.endsWith("/") && target !== "dist/client/",
    );
    expect(distFolders.map(([, t]) => t)).toEqual(
      expect.arrayContaining(["dist/server/", "dist/channel/", "dist/stdio-bridge/"]),
    );
    for (const [source, target] of distFolders) {
      expect(target.startsWith("dist/"), `${source} -> ${target} is outside dist/`).toBe(true);
    }
  });

  it("maps no other package.json at or under dist/ that would shadow the marker", () => {
    const shadows = Object.entries(resources).filter(
      ([source, target]) =>
        target !== MARKER_TARGET &&
        target.startsWith("dist/") &&
        (posix.basename(target) === "package.json" || posix.basename(source) === "package.json"),
    );
    expect(shadows).toEqual([]);
  });

  describe("Node honours the marker over a commonjs ancestor", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tandem-module-marker-"));
    afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

    // A layout shaped like an install folder below a home folder that holds a
    // `"type": "commonjs"` package.json (the failing case; a typeless one only
    // reparses, so it would not make the negative control fail).
    function layout(name: string, withMarker: boolean): string {
      const home = join(tmp, name);
      const server = join(home, "app", "dist", "server");
      mkdirSync(join(server, "file-io"), { recursive: true });
      writeFileSync(join(home, "package.json"), '{ "type": "commonjs" }\n');
      writeFileSync(
        join(server, "index.js"),
        'import { ok } from "./file-io/worker.js";\nprocess.stdout.write(ok);\n',
      );
      writeFileSync(join(server, "file-io", "worker.js"), 'export const ok = "MARKER_OK";\n');
      if (withMarker) {
        cpSync(resolve(SRC_TAURI, markerSources[0]), join(home, "app", MARKER_TARGET));
      }
      return join(server, "index.js");
    }

    const run = (entry: string) =>
      spawnSync(process.execPath, [entry], { cwd: tmp, encoding: "utf8", timeout: 30_000 });

    it("loads the ESM entry with the marker", () => {
      const r = run(layout("with", true));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe("MARKER_OK");
    });

    it("fails to load it without the marker (negative control)", () => {
      const r = run(layout("without", false));
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("MARKER_OK");
    });
  });
});
