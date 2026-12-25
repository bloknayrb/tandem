/** The plugin's zip (#1335): what is in it, and what the script refuses. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  archiveFiles,
  archiveManifest,
  assetUrl,
  differences,
  pinnedVersion,
  unzip,
  zip,
} from "../../scripts/plugin-archive.mjs";
import { CLAUDE_PLUGIN_INSTALL_COMMANDS } from "../../src/shared/constants.js";

const ROOT = resolve(__dirname, "../..");
const read = (path: string) => readFileSync(join(ROOT, path));
const manifest = JSON.parse(read(".claude-plugin/plugin.json").toString());

/** A package as npm would unpack it, with stand-ins for the built files. */
let dir: string;
const put = (path: string, data: string | Buffer) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), data);
};
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "plugin-archive-"));
  for (const path of [
    ".claude-plugin/plugin.json",
    "package.json",
    "LICENSE",
    "hooks/hooks.json",
    "hooks/tandem-wake.js",
    "hooks/tandem-wake.d.ts",
    "skills/tandem/SKILL.md",
  ])
    put(path, read(path));
  for (const path of ["channel/index.js", "stdio-bridge/index.js", "THIRD_PARTY_NOTICES.txt"])
    put(`dist/${path}`, `// ${path} é\n`);
  put("dist/server/index.js", "// never in the zip\n");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the plugin's zip", () => {
  it("holds the plugin and nothing else of the package", () => {
    expect([...archiveFiles(dir).keys()].sort()).toEqual([
      ".claude-plugin/plugin.json",
      "LICENSE",
      "README.md",
      "dist/THIRD_PARTY_NOTICES.txt",
      "dist/channel/index.js",
      "dist/stdio-bridge/index.js",
      "hooks/hooks.json",
      "hooks/tandem-wake.d.ts",
      "hooks/tandem-wake.js",
      "package.json",
      "skills/tandem/SKILL.md",
    ]);
  });

  it("starts its own files with node, and needs neither npx nor the registry", () => {
    const made = archiveManifest(manifest);
    const files = archiveFiles(dir);
    for (const [name, server] of Object.entries<{ command: string; args: string[]; env: object }>(
      made.mcpServers,
    )) {
      expect(server.command).toBe("node");
      const script = server.args[0]?.replace("${CLAUDE_PLUGIN_ROOT}/", "") ?? "";
      expect(files.has(script), `${name} starts ${script}`).toBe(true);
      expect(server.env).toEqual(manifest.mcpServers[name].env);
    }
    expect(JSON.stringify(made)).not.toMatch(/npx|npmjs/);
    expect(made).toMatchObject({
      name: "tandem",
      version: manifest.version,
      types: manifest.types,
    });
    expect(JSON.parse(files.get("package.json")?.toString() ?? "")).toEqual({
      name: "tandem-plugin",
      version: manifest.version,
      type: "module",
      private: true,
    });
  });

  it("refuses a server it cannot place, a missing file and mixed versions", () => {
    const odd = { ...manifest, mcpServers: { x: { command: "npx", args: ["-y", "x", "y"] } } };
    expect(() => archiveManifest(odd)).toThrow(/not a server/);
    expect(() => archiveFiles(join(dir, "dist"))).toThrow();
    put("package.json", JSON.stringify({ version: "0.0.1" }));
    expect(() => archiveFiles(dir)).toThrow(/0\.0\.1/);
    put("package.json", read("package.json"));
  });

  it("gives the same bytes every time, and reads them back", () => {
    const files = archiveFiles(dir);
    const bytes = zip(files);
    expect(zip(new Map([...files].reverse())).equals(bytes)).toBe(true);
    expect(differences(unzip(bytes), dir)).toEqual([]);
  });

  it("sees a file that is changed or added, and a zip made by anything else", () => {
    const files = archiveFiles(dir);
    files.set("dist/channel/index.js", Buffer.from("other"));
    files.set("extra.js", Buffer.from(""));
    expect(differences(unzip(zip(files)), dir).sort()).toEqual([
      "dist/channel/index.js",
      "extra.js",
    ]);
    const bytes = zip(files);
    expect(() => unzip(Buffer.concat([bytes, Buffer.from("x")]))).toThrow(/not a zip/);
    // An index that names another file than the one checked.
    const at = bytes.lastIndexOf("extra.js");
    const edited = Buffer.from(bytes);
    edited.write("other.js", at);
    expect(() => unzip(edited)).toThrow(/not a zip/);
  });
});

it("misses a file the zip lacks, and sees a dependency added to its package.json", () => {
  const files = archiveFiles(dir);
  files.delete("skills/tandem/SKILL.md");
  const own = JSON.parse(files.get("package.json")?.toString() ?? "");
  files.set("package.json", Buffer.from(JSON.stringify({ ...own, dependencies: { x: "1" } })));
  expect(differences(files, dir)).toEqual(["package.json", "skills/tandem/SKILL.md"]);
});

describe("the zip's own plugin.json", () => {
  const PLUGIN = ".claude-plugin/plugin.json";
  const wrongWith = (change: (made: typeof manifest) => void) => {
    const files = archiveFiles(dir);
    const made = JSON.parse(files.get(PLUGIN)?.toString() ?? "");
    change(made);
    files.set(PLUGIN, Buffer.from(JSON.stringify(made)));
    return differences(files, dir);
  };
  it("is a copy but for the servers, which start files of the zip", () => {
    expect(wrongWith(() => {})).toEqual([]);
    expect(wrongWith((made) => (made.version = "0.0.1"))).toEqual([PLUGIN]);
    expect(wrongWith((made) => (made.mcpServers.tandem.command = "sh"))).toEqual([PLUGIN]);
    expect(wrongWith((made) => (made.mcpServers.tandem.args = ["/tmp/x.js"]))).toEqual([PLUGIN]);
    expect(wrongWith((made) => made.mcpServers.tandem.args.unshift("-e"))).toEqual([PLUGIN]);
    const elsewhere = "http://192.0.2.1:3479";
    expect(wrongWith((made) => (made.mcpServers.tandem.env.TANDEM_URL = elsewhere))).toEqual([
      PLUGIN,
    ]);
    expect(wrongWith((made) => (made.mcpServers.more = made.mcpServers.tandem))).toEqual([PLUGIN]);
    expect(wrongWith((made) => made.network.hosts.push("example.com"))).toEqual([PLUGIN]);
  });

  it("comes with a README that gives the current install commands", () => {
    const readme = archiveFiles(dir).get("README.md")?.toString();
    for (const command of CLAUDE_PLUGIN_INSTALL_COMMANDS)
      expect(readme).toContain(`    ${command}\n`);
  });
});

describe("what marketplace.json may name", () => {
  const sha256 = "a".repeat(64);
  it("a stable tag, or the zip of one with its digest", () => {
    expect(pinnedVersion({ source: "github", repo: "x/y", ref: "v1.2.1" })).toBe("1.2.1");
    expect(pinnedVersion({ source: "archive", url: assetUrl("1.4.0"), sha256 })).toBe("1.4.0");
  });
  it.each([
    undefined,
    { source: "github", ref: "master" },
    { source: "github", ref: "v1.4.0-rc.1" },
    { source: "archive", url: assetUrl("1.4.0") },
    { source: "archive", url: assetUrl("1.4.0"), sha256: "abc" },
    { source: "archive", url: "https://example.com/v1.4.0/tandem-plugin-1.4.0.zip", sha256 },
    { source: "archive", url: assetUrl("1.4.0").replace("n-1.4.0", "n-1.4.1"), sha256 },
  ])("not %j", (source) => {
    expect(pinnedVersion(source)).toBeUndefined();
  });
});
