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
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

  it("puts every Node-loaded dist resource the bundle ships beneath the marker", () => {
    // Every resource sourced from the build output, file or folder, whatever
    // its target's spelling. Two need not sit under dist/: the browser-served
    // editor (never loaded by Node) and the notices text file.
    const NOT_NODE = new Set(["../dist/client/", "../dist/desktop/THIRD_PARTY_NOTICES.txt"]);
    const distResources = Object.entries(resources).filter(
      ([source]) => source.startsWith("../dist/") && !NOT_NODE.has(source),
    );
    expect(distResources.map(([, t]) => t)).toEqual(
      expect.arrayContaining([
        "dist/server/",
        "dist/channel/",
        "dist/stdio-bridge/",
        "dist/codex-acp/",
      ]),
    );
    for (const [source, target] of distResources) {
      const normalized = posix.normalize(target);
      expect(normalized.startsWith("dist/"), `${source} -> ${target} is outside dist/`).toBe(true);
    }
  });

  it("maps no other package.json at or under dist/ that would shadow the marker", () => {
    const shadows = Object.entries(resources).filter(
      ([source, target]) =>
        target !== MARKER_TARGET &&
        posix.normalize(target).startsWith("dist/") &&
        (posix.basename(target) === "package.json" || posix.basename(source) === "package.json"),
    );
    expect(shadows).toEqual([]);
  });

  it("finds no package.json inside a built dist folder the bundle ships", () => {
    // A package.json inside dist/server/ (say, one copied by a build step)
    // would shadow the marker for that folder. Checked against the built tree
    // where one exists, since the resource map cannot see inside a folder.
    const folders = Object.keys(resources)
      .filter((s) => s.startsWith("../dist/") && s.endsWith("/"))
      .map((s) => resolve(SRC_TAURI, s))
      .filter((dir) => existsSync(dir));
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : e.name === "package.json"
            ? [join(dir, e.name)]
            : [],
      );
    expect(folders.flatMap(walk)).toEqual([]);
  });

  // Without exactly one marker the first test above already fails and says why;
  // skip the spawn proof rather than crash it on an undefined path.
  describe.skipIf(markerSources.length !== 1)(
    "Node honours the marker over a commonjs ancestor",
    () => {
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
    },
  );
});
