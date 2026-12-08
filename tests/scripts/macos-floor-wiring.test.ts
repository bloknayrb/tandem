import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareVersions } from "../../scripts/ci/node-sidecar-pin.mjs";
import {
  checkManifestFloor,
  FLOOR_RE,
  floorFromConf,
  MANIFEST_KEY,
  stampManifest,
} from "../../scripts/ci/release-macos-floor.mjs";
import { DEFAULT_NODE_VERSION, NODE_MIN_MACOS } from "../../scripts/node-sidecar-version.mjs";
import { rustSourceDefining } from "../docs/rust-sources.js";

/**
 * #2687 — the macOS floor has one source, `tauri.conf.json`'s
 * `bundle.macOS.minimumSystemVersion`. tauri-bundler writes it into Info.plist
 * (`LSMinimumSystemVersion`, which macOS checks at launch), and the release
 * workflow stamps it into `latest.json` as `minimum_macos`, which the
 * updater's floor guard (`src-tauri/src/os_floor.rs`) reads. The bundled Node
 * has a floor of its own, so the configured value must be at least
 * `NODE_MIN_MACOS`, and that constant must be the one Node publishes for the
 * pinned line. A Node bump that raises the floor fails here until both move.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The oldest macOS each Node line's official darwin binaries support, from
 * that line's `BUILDING.md` "Platform list". An unlisted major fails the test:
 * add its row from the release's own BUILDING.md, never by guessing.
 */
const NODE_MACOS_FLOOR_BY_MAJOR: Record<number, string> = {
  22: "11.0",
  24: "13.5",
  26: "13.5",
};

const conf = JSON.parse(readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8"));
const rust = readFileSync(path.join(ROOT, "src-tauri/src/os_floor.rs"), "utf8");

describe("#2687 the macOS floor's value", () => {
  it("NODE_MIN_MACOS is the floor Node publishes for the pinned major", () => {
    const major = Number(DEFAULT_NODE_VERSION.split(".")[0]);
    const expected = NODE_MACOS_FLOOR_BY_MAJOR[major];
    if (expected === undefined) {
      throw new Error(
        `no macOS floor recorded for Node ${major}; add it from that line's BUILDING.md`,
      );
    }
    expect(NODE_MIN_MACOS).toBe(expected);
  });

  it("tauri.conf.json sets a floor every shipped updater can parse", () => {
    const floor = floorFromConf(conf);
    if (floor === null)
      throw new Error("tauri.conf.json sets no bundle.macOS.minimumSystemVersion");
    expect(floor).toMatch(FLOOR_RE);
  });

  it("the configured floor is at or above the bundled Node's", () => {
    const floor = floorFromConf(conf) as string;
    expect(
      compareVersions(floor, NODE_MIN_MACOS),
      `${floor} is below Node's ${NODE_MIN_MACOS}`,
    ).toBeGreaterThanOrEqual(0);
  });
});

describe("#2687 release-macos-floor.mjs", () => {
  it("names the key the Rust guard reads", () => {
    // Matched against comment- and test-stripped code, so a commented-out
    // copy cannot satisfy it.
    const source = rustSourceDefining(/pub const MANIFEST_KEY: &str = /, "MANIFEST_KEY");
    expect(source.code).toContain(`pub const MANIFEST_KEY: &str = "${MANIFEST_KEY}";`);
  });

  it("FLOOR_RE agrees with os_floor::parse on the Rust tests' own cases", () => {
    // Read both lists out of the Rust tests, so a case added there is checked
    // here too: a value this script accepts must parse in every client.
    const good = [...rust.matchAll(/assert_eq!\(parse\("([^"]*)"\), Some\(/g)].map((m) => m[1]);
    const badBlock = /fn rejects_anything_else\(\) \{\s*for bad in \[([\s\S]*?)\]/.exec(rust)?.[1];
    if (good.length === 0 || badBlock === undefined) {
      throw new Error("could not find os_floor.rs's parse test cases");
    }
    const bad = [...badBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    expect(bad.length).toBeGreaterThan(5);
    for (const v of good) expect(FLOOR_RE.test(v as string), `${v} should pass`).toBe(true);
    for (const v of bad) expect(FLOOR_RE.test(v as string), `${v} should fail`).toBe(false);
  });

  it("floorFromConf returns null when unset and throws on a bad value", () => {
    expect(floorFromConf({})).toBeNull();
    expect(floorFromConf({ bundle: { macOS: {} } })).toBeNull();
    expect(floorFromConf({ bundle: { macOS: { minimumSystemVersion: "13.5" } } })).toBe("13.5");
    for (const bad of ["13.x", "1000", 13.5, ""]) {
      expect(() => floorFromConf({ bundle: { macOS: { minimumSystemVersion: bad } } })).toThrow();
    }
  });

  it("stampManifest sets the key, replaces a stale one, and removes it with no floor", () => {
    const manifest = { version: "1.0.0", platforms: { a: 1 } };
    expect(stampManifest(manifest, "13.5")).toEqual({ ...manifest, [MANIFEST_KEY]: "13.5" });
    expect(stampManifest({ ...manifest, [MANIFEST_KEY]: "11.0" }, "13.5")).toEqual({
      ...manifest,
      [MANIFEST_KEY]: "13.5",
    });
    expect(stampManifest({ ...manifest, [MANIFEST_KEY]: "11.0" }, null)).toEqual(manifest);
    expect(manifest).toEqual({ version: "1.0.0", platforms: { a: 1 } });
  });

  it("checkManifestFloor passes only an exact match, or absence with no floor", () => {
    const m = { version: "1.0.0" };
    expect(checkManifestFloor({ ...m, [MANIFEST_KEY]: "13.5" }, "13.5").ok).toBe(true);
    expect(checkManifestFloor(m, null).ok).toBe(true);
    expect(checkManifestFloor(m, "13.5").ok).toBe(false);
    expect(checkManifestFloor({ ...m, [MANIFEST_KEY]: "11.0" }, "13.5").ok).toBe(false);
    expect(checkManifestFloor({ ...m, [MANIFEST_KEY]: 13.5 }, "13.5").ok).toBe(false);
    expect(checkManifestFloor({ ...m, [MANIFEST_KEY]: "13.5" }, null).ok).toBe(false);
  });
});
