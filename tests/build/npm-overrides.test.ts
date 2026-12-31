import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * An override of a package we also list ourselves must point at our own entry.
 *
 * npm refuses to install a version of a direct dependency that differs from its
 * override (EOVERRIDE), so a range written out twice makes Dependabot's npm job
 * fail for that package every week. `"$ws"` means "the version we list for ws".
 *
 * An override nested under another package never conflicts with our own entry,
 * so it may name a range of its own.
 */
type Overrides = Record<string, string | Record<string, unknown>>;

const manifest = JSON.parse(readFileSync(path.join(__dirname, "../../package.json"), "utf-8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  overrides: Overrides;
};

const direct = new Set(
  Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
  }),
);

/** `[package, version]` for each override of a direct dependency's own version. */
function ownVersions(overrides: Overrides): Array<[string, unknown]> {
  return Object.entries(overrides)
    .map(([key, value]): [string, unknown] => [
      // `ws@^8` overrides `ws`; a scope's leading `@` stays.
      key.replace(/(?<=.)@.*$/, ""),
      typeof value === "string" ? value : value["."],
    ])
    .filter(([name, version]) => direct.has(name) && version !== undefined);
}

const writtenTwice = (overrides: Overrides) =>
  ownVersions(overrides).filter(([name, version]) => version !== `$${name}`);

/** Every `$name` in the overrides, nested ones too, that names no entry of ours. */
function danglingReferences(overrides: Record<string, unknown>): string[] {
  return Object.values(overrides).flatMap((value) => {
    if (typeof value === "string") {
      return value.startsWith("$") && !direct.has(value.slice(1)) ? [value] : [];
    }
    return danglingReferences(value as Record<string, unknown>);
  });
}

describe("package.json overrides", () => {
  it("point at our own entry for a package we list", () => {
    expect(writtenTwice(manifest.overrides)).toEqual([]);
  });

  it("only point at an entry that exists", () => {
    expect(danglingReferences(manifest.overrides)).toEqual([]);
    expect(danglingReferences({ "not-ours": "$not-ours" })).toEqual(["$not-ours"]);
    expect(danglingReferences({ tsup: { esbuild: "$not-ours" } })).toEqual(["$not-ours"]);
  });

  it("are caught in every form npm refuses", () => {
    expect(writtenTwice({ ws: "^8.0.0" })).toHaveLength(1);
    expect(writtenTwice({ "ws@^8": "^8.0.0" })).toHaveLength(1);
    expect(writtenTwice({ ws: { ".": "^8.0.0" } })).toHaveLength(1);
    expect(writtenTwice({ "@playwright/test": "^1.0.0" })).toHaveLength(1);
    expect(writtenTwice({ ws: "$ws", "happy-dom": { ws: "^8.0.0" } })).toEqual([]);
  });
});
