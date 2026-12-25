#!/usr/bin/env node
/**
 * The Claude Code plugin as one zip (#1335), made from the PUBLISHED npm package.
 *
 *   node scripts/plugin-archive.mjs build <package dir> [out.zip]
 *     Zips an unpacked `tandem-editor` package (or a built checkout, to try one).
 *   node scripts/plugin-archive.mjs pin <version>
 *     After the release and npm: builds the zip from npm, uploads it to the GitHub
 *     Release and points .claude-plugin/marketplace.json at it.
 *   node scripts/plugin-archive.mjs verify
 *     Checks what marketplace.json points at: the digest, and what the zip holds
 *     against the npm package. Passes when it still names a git tag.
 *
 * Why a zip: an install from git carries no `dist/`, so its servers start through
 * `npx`, which needs npm on Claude Code's PATH and the registry at every start.
 * The committed plugin.json keeps that form for such installs; the zip's copy
 * starts the bundled scripts with `node`.
 *
 * Why from npm and not from a release job: the npm package is built and published
 * with provenance by publish.yml. Copying its files adds no build beside a token
 * that can write to a release. The zip is stored, sorted and undated, so one
 * version gives the same bytes everywhere. Never delete or replace an uploaded
 * zip: Claude Code refuses one whose digest differs from marketplace.json's.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { crc32 } from "node:zlib";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MARKETPLACE = join(ROOT, ".claude-plugin/marketplace.json");
const PACKAGE = "tandem-editor";
const REPO = "bloknayrb/tandem";
const STABLE = /^\d+\.\d+\.\d+$/;

/** Copied as they are. A directory brings everything in it. */
const COPIED = [
  "LICENSE",
  "dist/THIRD_PARTY_NOTICES.txt",
  "dist/channel/index.js",
  "dist/stdio-bridge/index.js",
  "hooks",
  "skills/tandem",
];
/** Written by this script instead. */
const WRITTEN = new Set([".claude-plugin/plugin.json", "package.json", "README.md"]);
/** `tandem <subcommand>`, as plugin.json starts it, and the script that is the same thing. */
const SCRIPTS = { "mcp-stdio": "dist/stdio-bridge/index.js", channel: "dist/channel/index.js" };

const README = `# Tandem for Claude Code

Tandem is a document editor that you and Claude work in together. This plugin gives Claude Code
Tandem's tools and its skill, and wakes Claude when you comment or write to it in Tandem.

You need the Tandem app running (https://tandem.ink) and Node.js 22.12 or newer on the PATH that
Claude Code starts with. Waking Claude needs Claude Code 2.1.333 or newer.

Install it with:

    claude plugin marketplace add https://raw.githubusercontent.com/${REPO}/master/.claude-plugin/marketplace.json
    claude plugin install tandem@tandem-editor

Help: https://github.com/${REPO}/blob/master/docs/troubleshooting.md
`;

const json = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

/** The scripts are ES modules. No dependencies, so Claude Code installs none. */
const packageJson = (version) =>
  json({ name: "tandem-plugin", version, type: "module", private: true });

/** The committed manifest, changed to start the zip's own scripts. */
export function archiveManifest(manifest) {
  const { icon: _icon, ...rest } = manifest;
  const mcpServers = Object.fromEntries(
    Object.entries(manifest.mcpServers).map(([name, server]) => {
      const script = SCRIPTS[server.args?.at(-1)];
      if (server.command !== "npx" || !script)
        throw new Error(`plugin.json's "${name}" is not a server this script knows`);
      return [name, { ...server, command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/${script}`] }];
    }),
  );
  const hosts = manifest.network.hosts.filter((host) => host !== "registry.npmjs.org");
  return { ...rest, network: { ...manifest.network, hosts }, mcpServers };
}

function walk(dir, path) {
  const full = join(dir, path);
  if (!existsSync(full)) throw new Error(`${path} is missing from ${dir}`);
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full).flatMap((name) => walk(dir, `${path}/${name}`));
}

/** Every file of the zip, by its path in it. */
export function archiveFiles(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, ".claude-plugin/plugin.json"), "utf8"));
  const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (manifest.version !== version)
    throw new Error(`plugin.json says ${manifest.version} and package.json ${version}`);
  const files = new Map(
    COPIED.flatMap((path) => walk(dir, path)).map((path) => [path, readFileSync(join(dir, path))]),
  );
  files.set(".claude-plugin/plugin.json", json(archiveManifest(manifest)));
  files.set("package.json", packageJson(version));
  files.set("README.md", Buffer.from(README));
  return files;
}

/** A zip with nothing in it that depends on the machine, the time or a compressor. */
export function zip(files) {
  const DATE = 0x21; // 1980-01-01, the format's first day.
  const UTF8 = 0x800;
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const name of [...files.keys()].sort()) {
    const data = files.get(name);
    const path = Buffer.from(name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(UTF8, 2);
    common.writeUInt16LE(DATE, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    parts.push(Buffer.from("PK\x03\x04"), common, path, data);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((0o100644 << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    // Made by Unix, so the mode above counts.
    directory.push(Buffer.from("PK\x01\x02\x14\x03"), common, tail, path);
    offset += 4 + common.length + path.length + data.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(files.size, 4);
  end.writeUInt16LE(files.size, 6);
  end.writeUInt32LE(index.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, index, Buffer.from("PK\x05\x06"), end]);
}

/** Reads back a zip made by `zip` above, and refuses any other. */
export function unzip(bytes) {
  const files = new Map();
  let at = 0;
  while (bytes.readUInt32LE(at) === 0x04034b50) {
    const [method, size, nameLength, extra] = [
      bytes.readUInt16LE(at + 8),
      bytes.readUInt32LE(at + 22),
      bytes.readUInt16LE(at + 26),
      bytes.readUInt16LE(at + 28),
    ];
    if (method !== 0 || extra !== 0) throw new Error("not a zip that this script made");
    const start = at + 30 + nameLength;
    const name = bytes.toString("utf8", at + 30, start);
    if (files.has(name)) throw new Error(`${name} is in the zip twice`);
    files.set(name, bytes.subarray(start, start + size));
    at = start + size;
  }
  // The index is what an unzipper follows, so it must say the same.
  if (!zip(files).equals(bytes)) throw new Error("not a zip that this script made");
  return files;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const assetName = (version) => `tandem-plugin-${version}.zip`;
export const assetUrl = (version) =>
  `https://github.com/${REPO}/releases/download/v${version}/${assetName(version)}`;

/** The version marketplace.json's plugin entry names, in either shape it can have. */
export function pinnedVersion(source) {
  if (source?.source === "github") return /^v(\d+\.\d+\.\d+)$/.exec(source.ref ?? "")?.[1];
  if (source?.source !== "archive" || !/^[0-9a-f]{64}$/.test(source.sha256 ?? "")) return undefined;
  const version = /\/v(\d+\.\d+\.\d+)\//.exec(source.url ?? "")?.[1];
  return version && source.url === assetUrl(version) ? version : undefined;
}

const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    shell: process.platform === "win32" && command === "npm",
    ...options,
  });

async function withTempDir(use) {
  const dir = mkdtempSync(join(tmpdir(), "tandem-plugin-"));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Installs the published package, once npm vouches for where it was built. */
function installPublished(version, dir) {
  writeFileSync(join(dir, "package.json"), '{"private":true}\n');
  // Without scripts: nothing from the package or its dependencies runs here.
  const flags = ["--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev"];
  run("npm", ["install", ...flags, "--save-exact", `${PACKAGE}@${version}`], { cwd: dir });
  const has = run("npm", ["view", `${PACKAGE}@${version}`, "dist.attestations.url"]).trim();
  if (!has) throw new Error(`${PACKAGE}@${version} has no provenance on npm`);
  run("npm", ["audit", "signatures"], { cwd: dir });
  return join(dir, "node_modules", PACKAGE);
}

/** The published package's own files, without its dependencies. */
function unpackPublished(version, dir) {
  run("npm", ["pack", "--ignore-scripts", "--silent", `${PACKAGE}@${version}`], { cwd: dir });
  run("tar", ["-xzf", `${PACKAGE}-${version}.tgz`], { cwd: dir });
  return join(dir, "package");
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const readMarketplace = () => JSON.parse(readFileSync(MARKETPLACE, "utf8"));
const pluginEntry = (marketplace) => marketplace.plugins.find((p) => p.name === "tandem");

async function pin(version) {
  if (!STABLE.test(version)) throw new Error("pin takes a stable version, such as 1.4.0");
  const release = JSON.parse(run("gh", ["api", `repos/${REPO}/releases/tags/v${version}`]));
  if (release.draft || release.prerelease) throw new Error(`v${version} is not a stable release`);
  const bytes = await withTempDir((dir) => zip(archiveFiles(installPublished(version, dir))));
  const digest = sha256(bytes);
  const name = assetName(version);
  if (!release.assets.some((asset) => asset.name === name)) {
    await withTempDir((dir) => {
      writeFileSync(join(dir, name), bytes);
      run("gh", ["release", "upload", `v${version}`, join(dir, name), "--repo", REPO]);
    });
  }
  const url = assetUrl(version);
  const served = sha256(await download(url));
  if (served !== digest)
    throw new Error(`${url} is not the zip made from npm (${served}, not ${digest})`);
  const marketplace = readMarketplace();
  pluginEntry(marketplace).source = { source: "archive", url, sha256: digest };
  writeFileSync(MARKETPLACE, json(marketplace));
  console.log(`marketplace.json now installs ${name} (${digest})`);
}

/**
 * The files of a zip that are not what its npm package has, or that it lacks. The
 * README is the one file not compared: a reworded one would fail every older zip.
 * A change to how `archiveManifest` or `packageJson` writes does fail them, until
 * the next `pin`; that is the price of comparing all of what gets run.
 */
export function differences(zipped, dir) {
  const same = (name) => {
    const path = join(dir, name);
    return existsSync(path) && readFileSync(path).equals(zipped.get(name));
  };
  const wrong = [...zipped.keys()].filter((name) => !WRITTEN.has(name) && !same(name));
  const missing = COPIED.filter((path) => existsSync(join(dir, path)))
    .flatMap((path) => walk(dir, path))
    .filter((name) => !zipped.has(name));
  // Claude Code installs what a package.json depends on, so it may name nothing more.
  const own = zipped.get("package.json") ?? Buffer.alloc(0);
  const { icon: _icon, ...npm } = JSON.parse(
    readFileSync(join(dir, ".claude-plugin/plugin.json"), "utf8"),
  );
  const made = JSON.parse(zipped.get(".claude-plugin/plugin.json") ?? "{}");
  if (!isDeepStrictEqual(made, archiveManifest(npm))) wrong.push(".claude-plugin/plugin.json");
  if (!own.equals(packageJson(npm.version))) wrong.push("package.json");
  return [...wrong, ...missing];
}

async function verify() {
  const { source } = pluginEntry(readMarketplace());
  const version = pinnedVersion(source);
  if (!version) throw new Error("marketplace.json names neither a release tag nor a pinned zip");
  if (source.source === "github") {
    console.log(`marketplace.json installs from the tag v${version}: no zip to check`);
    return;
  }
  const bytes = await download(source.url);
  if (sha256(bytes) !== source.sha256) throw new Error(`${source.url} is not the pinned zip`);
  const wrong = await withTempDir((dir) =>
    differences(unzip(bytes), unpackPublished(version, dir)),
  );
  if (wrong.length > 0) throw new Error(`not what npm has for ${version}: ${wrong.join(", ")}`);
  console.log(`${assetName(version)} is the pinned zip, and its files are npm's`);
}

async function main([command, argument, out]) {
  if (command === "build" && argument) {
    const bytes = zip(archiveFiles(resolve(argument)));
    if (out) writeFileSync(out, bytes);
    console.log(sha256(bytes));
  } else if (command === "pin" && argument) await pin(argument.replace(/^v/, ""));
  else if (command === "verify") await verify();
  else throw new Error("usage: plugin-archive.mjs build <dir> [out.zip] | pin <version> | verify");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`plugin-archive: ${error.message}`);
    process.exit(1);
  });
}
