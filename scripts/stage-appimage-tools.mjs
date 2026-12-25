#!/usr/bin/env node
/**
 * Put the programs that package the Linux AppImage in place, checked, before
 * the build.
 *
 *   node scripts/stage-appimage-tools.mjs            stage them
 *   node scripts/stage-appimage-tools.mjs --verify   after a build: they are what it used
 *
 * The Tauri CLI fetches these itself when its cache lacks them and does not check
 * them. So each is downloaded here, from a versioned release, compared with the
 * hash below, and stored in that cache. The CLI copies them from there into the
 * bundle's tools folder, overwriting what is in it, so staging them in that
 * folder does nothing. Its own downloads are then pointed at an address that
 * answers nothing, so a tool this script missed is not fetched, and the build or
 * --verify fails. The AppImage runtime (the first 944,632 bytes of every
 * AppImage, which starts it) has no versioned release of the build Tandem ships,
 * so it is committed: src-tauri/appimage/runtime-x86_64 is what every AppImage
 * from 0.30.0 to 1.2.1 starts with.
 *
 * The cache paths and the linuxdeploy commit belong to one CLI version. A new
 * @tauri-apps/cli may want others, so
 * tests/scripts/appimage-tools-wiring.test.ts fails until CLI_VERSION follows.
 * To follow it: run a Linux build without this script and with no
 * ~/.cache/tauri, and compare its "Downloading" lines and that folder with TOOLS.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TOOLS_DIR = "src-tauri/target/release/bundle/appimage/tools";

/** The CLI's cache, as Rust's `dirs` crate finds it on Linux. */
const cacheDir = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "tauri");

/** Nothing listens here, so a download through it fails at once. */
const NO_DOWNLOADS = "http://127.0.0.1:9";

export const CLI_VERSION = "2.13.1";

export const RUNTIME = {
  path: "src-tauri/appimage/runtime-x86_64",
  sha256: "617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46",
};

export const TOOLS = [
  {
    name: "AppRun-x86_64",
    cache: "AppRun-x86_64",
    url: "https://github.com/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64",
    sha256: "f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f",
  },
  {
    name: "linuxdeploy-07333c6-x86_64.AppImage",
    cache: "linuxdeploy-07333c6-x86_64/linuxdeploy-07333c6-x86_64.AppImage",
    url: "https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage",
    sha256: "36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62",
    // The CLI blanks the AppImage marker (bytes 8 to 10) of its copy in the tools
    // folder, so a system set up to intercept AppImages leaves that one alone.
    blankMarker: true,
  },
  {
    name: "linuxdeploy-plugin-appimage.AppImage",
    cache: "linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage",
    url: "https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1/linuxdeploy-plugin-appimage-x86_64.AppImage",
    sha256: "992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3",
  },
];

/** Written by the CLI from its own binary, so the lockfile's hash covers them. */
export const FROM_CLI = ["linuxdeploy-plugin-gstreamer.sh", "linuxdeploy-plugin-gtk.sh"];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** `bytes`, or an error if they are not the expected file. */
export function checked(file, bytes) {
  const actual = sha256(bytes);
  if (actual !== file.sha256) {
    throw new Error(`${file.name ?? file.path}: expected sha256 ${file.sha256}, got ${actual}`);
  }
  return bytes;
}

async function download(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      if (attempt === 4) throw new Error(`could not download ${url}: ${err.message}`);
      await new Promise((done) => setTimeout(done, attempt * 5_000));
    }
  }
}

/** Store the checked tools in `cache` and return the environment the build needs. */
export async function stage(root, cache, get = download) {
  const runtime = join(root, RUNTIME.path);
  checked(RUNTIME, readFileSync(runtime));
  // Everything is checked before anything is stored.
  const files = await Promise.all(
    TOOLS.map(async (tool) => [tool.cache, checked(tool, await get(tool.url))]),
  );
  for (const [name, bytes] of files) {
    const path = join(cache, name);
    mkdirSync(dirname(path), { recursive: true });
    // Removed first: `mode` applies only to a file that is created.
    rmSync(path, { force: true });
    writeFileSync(path, bytes, { mode: 0o755 });
  }
  console.error(`staged ${files.length} checked tools in ${cache}`);
  return {
    // The AppImage plugin passes this on; without it, it downloads a runtime.
    LDAI_RUNTIME_FILE: runtime,
    TAURI_BUNDLER_TOOLS_GITHUB_MIRROR: NO_DOWNLOADS,
  };
}

/** Every way the tools folder and the built AppImage differ from what was staged. */
export function problemsAfterBuild(root) {
  const problems = [];
  const dir = join(root, TOOLS_DIR);
  const present = existsSync(dir) ? readdirSync(dir) : [];
  for (const name of present) {
    if (![...TOOLS.map((t) => t.name), ...FROM_CLI].includes(name)) {
      problems.push(`the build fetched ${name}, which nothing checked`);
    }
  }
  // Only the CLI writes these, so without them it did not use this folder.
  for (const name of FROM_CLI) {
    if (!present.includes(name)) problems.push(`${name} is missing`);
  }
  for (const tool of TOOLS) {
    if (!present.includes(tool.name)) {
      problems.push(`${tool.name} is missing`);
      continue;
    }
    const bytes = Buffer.from(readFileSync(join(dir, tool.name)));
    // Undo the marker, which is always "AI" and the type, 2.
    if (tool.blankMarker) bytes.set([0x41, 0x49, 0x02], 8);
    if (sha256(bytes) !== tool.sha256) problems.push(`${tool.name} is not the checked file`);
  }
  const bundles = join(dir, "..");
  const images = existsSync(bundles)
    ? readdirSync(bundles).filter((name) => name.endsWith(".AppImage"))
    : [];
  if (images.length !== 1) problems.push(`expected one AppImage, found ${images.length}`);
  const runtime = readFileSync(join(root, RUNTIME.path));
  for (const name of images) {
    // appimagetool writes a 16-byte digest into the runtime and changes nothing else.
    const head = readFileSync(join(bundles, name)).subarray(0, runtime.length);
    const differs = (i) => head[i] !== runtime[i];
    let first = 0;
    while (first < runtime.length && !differs(first)) first++;
    let last = runtime.length - 1;
    while (last > first && !differs(last)) last--;
    if (last - first >= 16) problems.push(`${name} does not start with the committed runtime`);
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "--verify") {
      checked(RUNTIME, readFileSync(join(ROOT, RUNTIME.path)));
      const problems = problemsAfterBuild(ROOT);
      if (problems.length > 0) throw new Error(problems.join("; "));
      console.error("the AppImage was built with the staged tools and runtime");
    } else {
      for (const [name, value] of Object.entries(await stage(ROOT, cacheDir()))) {
        if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `${name}=${value}\n`);
        else console.log(`export ${name}=${value}`);
      }
    }
  } catch (err) {
    console.error(`::error::AppImage tools: ${err.message}`);
    process.exit(1);
  }
}
