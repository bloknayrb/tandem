#!/usr/bin/env node

/**
 * Download a platform-appropriate Node.js binary and place it in
 * src-tauri/binaries/ with the target-triple name Tauri expects.
 *
 * Usage:
 *   node scripts/download-node-sidecar.mjs [--target <triple>] [--node-version <version>]
 *
 * If --target is omitted, detects the host triple via `rustc -vV`.
 * The version and the expected archive hashes come from
 * scripts/node-sidecar-version.mjs -- see that file for why they live apart
 * from this one, and why a fetched checksum is not an integrity control.
 */

import { execFileSync, execSync } from "child_process";
import { createHash } from "crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { fileURLToPath } from "url";
import { DEFAULT_NODE_VERSION, NODE_ARCHIVE_SHA256 } from "./node-sidecar-version.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..");
const BINARIES_DIR = join(PROJECT_ROOT, "src-tauri", "binaries");

// Node.js binary is at least 20MB on all platforms
const MIN_SIDECAR_SIZE = 20 * 1024 * 1024;

// Map Rust target triples to Node.js download platform/arch
const TRIPLE_MAP = {
  "x86_64-pc-windows-msvc": { platform: "win", arch: "x64", binary: "node.exe" },
  "aarch64-pc-windows-msvc": { platform: "win", arch: "arm64", binary: "node.exe" },
  "x86_64-apple-darwin": { platform: "darwin", arch: "x64", binary: "bin/node" },
  "aarch64-apple-darwin": { platform: "darwin", arch: "arm64", binary: "bin/node" },
  "x86_64-unknown-linux-gnu": { platform: "linux", arch: "x64", binary: "bin/node" },
  "aarch64-unknown-linux-gnu": { platform: "linux", arch: "arm64", binary: "bin/node" },
};

function getArg(name) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

function detectHostTriple() {
  const output = execSync("rustc -vV", { encoding: "utf-8" });
  const match = output.match(/^host:\s*(.+)$/m);
  if (!match) throw new Error("Could not detect host triple from `rustc -vV`");
  return match[1].trim();
}

async function download(url, destPath) {
  console.log(`Downloading ${url}`);
  const tmpPath = destPath + ".tmp";
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
    if (!resp.body) throw new Error(`No response body from ${url}`);
    await pipeline(Readable.fromWeb(resp.body), createWriteStream(tmpPath));
    renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* already gone */
    }
    throw err;
  }
}

const isCI = process.env.CI === "true";

/**
 * Check the downloaded archive against the hash committed in
 * node-sidecar-version.mjs. Unlike the fetched SHASUMS256.txt below, this one
 * did not travel with the file it describes -- an adversary who can serve a
 * malicious tarball from nodejs.org or its CDN can serve the matching fetched
 * hash too, but cannot change a hash committed to this repository.
 *
 * Only applies when the version being downloaded is the pinned one; an explicit
 * `--node-version` is a deliberate override and has no committed hash.
 */
function verifyCommittedChecksum(archivePath, archiveName, nodeVersion, targetTriple) {
  if (nodeVersion !== DEFAULT_NODE_VERSION) {
    // An explicit `--node-version` is a deliberate override and has no committed
    // hash, so this check has nothing to compare against and steps aside.
    //
    // Say what that actually leaves, rather than "the fetched SHASUMS256.txt
    // alone", which reads like a second line of defence and outside CI is not
    // one: every failure branch in `verifyChecksum` below warns and RETURNS when
    // `isCI` is false, so on a developer machine a failed or blocked fetch means
    // the archive is verified by nothing at all. That degradation predates this
    // change and is deliberate (it keeps an offline build working); what did not
    // exist before was a comment implying coverage it does not have.
    //
    // The pinned path is unaffected either way -- it reaches the committed hash
    // below, which throws on mismatch and never degrades.
    console.warn(
      `Node ${nodeVersion} was requested explicitly (pin is ${DEFAULT_NODE_VERSION}) -- ` +
        "no committed hash to check against. Outside CI the fetched SHASUMS256.txt " +
        "check also degrades to a warning if it cannot be reached, so this archive " +
        "may end up verified by nothing. Build the pinned version for an integrity-checked binary.",
    );
    return;
  }
  const expected = NODE_ARCHIVE_SHA256[targetTriple];
  if (!expected) {
    throw new Error(
      `No committed SHA-256 for ${targetTriple} in scripts/node-sidecar-version.mjs. ` +
        "Add one before building this target -- see that file's bump instructions.",
    );
  }
  const actual = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `Committed checksum mismatch for ${archiveName}!\n` +
        `Expected: ${expected}\n` +
        `Got:      ${actual}\n` +
        "The downloaded archive is not the one this repository pinned. Do NOT bundle it.",
    );
  }
  console.log(`Committed checksum verified: ${archiveName}`);
}

async function verifyChecksum(archivePath, archiveName, nodeVersion) {
  const shaUrl = `https://nodejs.org/dist/v${nodeVersion}/SHASUMS256.txt`;
  let resp;
  try {
    resp = await fetch(shaUrl);
  } catch (err) {
    if (isCI) throw new Error(`Checksum fetch failed in CI: ${err.message}`);
    console.warn("WARNING: Could not fetch checksums — skipping verification");
    return;
  }
  if (!resp.ok) {
    if (isCI) throw new Error(`Checksum fetch returned HTTP ${resp.status} in CI`);
    console.warn(`WARNING: Checksum fetch returned HTTP ${resp.status} — skipping verification`);
    return;
  }
  const shasums = await resp.text();
  const line = shasums.split("\n").find((l) => l.includes(archiveName));
  if (!line) {
    if (isCI) throw new Error(`No checksum found for ${archiveName} in CI`);
    console.warn(`WARNING: No checksum found for ${archiveName} — skipping verification`);
    return;
  }
  const expectedHash = line.split(/\s+/)[0];
  const fileBuffer = readFileSync(archivePath);
  const actualHash = createHash("sha256").update(fileBuffer).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(
      `Checksum mismatch for ${archiveName}!\n` +
        `Expected: ${expectedHash}\n` +
        `Got:      ${actualHash}\n` +
        `Delete ${archivePath} and re-run, or check your network connection.`,
    );
  }
  console.log(`Checksum verified: ${archiveName}`);
}

function extractTarGz(archivePath, nodeVersion, info, outputPath, licencePath) {
  const prefix = `node-v${nodeVersion}-${info.platform}-${info.arch}`;
  const entryPath = `${prefix}/${info.binary}`;

  try {
    execSync(
      `tar -xzf "${archivePath}" -C "${dirname(outputPath)}" --strip-components=2 "${entryPath}"`,
      { stdio: "inherit" },
    );
  } catch (err) {
    throw new Error(
      `Failed to extract Node.js binary from archive. ` +
        `Expected entry: ${entryPath}. ` +
        `This may indicate download corruption — delete ${archivePath} and re-run.\n` +
        `Original error: ${err.message} (exit code ${err.status})`,
    );
  }

  // tar extracts to dirname(outputPath)/node — rename to final sidecar name
  const extractedName = join(dirname(outputPath), "node");
  if (extractedName !== outputPath) {
    renameSync(extractedName, outputPath);
  }
  chmodSync(outputPath, 0o755);

  // Node's LICENSE sits at the archive root (<prefix>/LICENSE), one level up from
  // bin/node, so it needs its own extraction with --strip-components=1 — the
  // binary's =2 would strip it away entirely. A private temp dir, because a bare
  // binaries/LICENSE would collide between two targets downloading at once.
  const licenceTmp = mkdtempSync(join(dirname(licencePath), "_licence-"));
  try {
    execSync(
      `tar -xzf "${archivePath}" -C "${licenceTmp}" --strip-components=1 "${prefix}/LICENSE"`,
      { stdio: "inherit" },
    );
    renameSync(join(licenceTmp, "LICENSE"), licencePath);
  } catch (err) {
    throw new Error(
      `Failed to extract ${prefix}/LICENSE from the Node.js archive.\n` +
        `Original error: ${err.message} (exit code ${err.status})`,
    );
  } finally {
    rmSync(licenceTmp, { recursive: true, force: true });
  }
}

function extractZip(archivePath, nodeVersion, info, outputPath, licencePath) {
  const prefix = `node-v${nodeVersion}-win-${info.arch}`;
  const tempDir = join(dirname(archivePath), "_node_extract");

  // Windows' own tar.exe (bsdtar, in System32 since Windows 10 1803) reads zip.
  // Not `Expand-Archive`: started from a PowerShell 7 parent, Windows
  // PowerShell 5.1 inherits PSModulePath, loads PowerShell 7's Archive module
  // and fails with "Cannot find an overload for ExtractToDirectory" (#2500),
  // which broke the v0.32.0 tag build once the runner image carried 7.7.
  // The full path, because under Git Bash a bare `tar` is GNU tar, which
  // cannot read zip. No shell, so no quoting of the paths.
  const systemTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  // Checked before the `try`, so the catch below cannot rewrap a missing tool
  // as "download corruption" and send the reader to re-download (#2508).
  if (!existsSync(systemTar)) {
    throw new Error(
      `tar.exe not found at ${systemTar}; it is needed to unpack the Node.js zip ` +
        "and ships in System32 on Windows 10 1803 and later. The download itself is fine.",
    );
  }
  try {
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    execFileSync(
      systemTar,
      ["-xf", archivePath, "-C", tempDir, `${prefix}/${info.binary}`, `${prefix}/LICENSE`],
      { stdio: "inherit" },
    );
  } catch (err) {
    throw new Error(
      `Failed to extract Node.js zip archive with ${systemTar}. ` +
        `This may indicate download corruption — delete ${archivePath} and re-run.\n` +
        `Original error: ${err.message} (exit code ${err.status})`,
    );
  }

  try {
    const extracted = join(tempDir, prefix, info.binary);
    renameSync(extracted, outputPath);
    renameSync(join(tempDir, prefix, "LICENSE"), licencePath);
  } finally {
    // Clean up temp dir using Node.js API (cross-platform, no shell quoting issues)
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// --- Main ---

const nodeVersion = getArg("--node-version") || DEFAULT_NODE_VERSION;
const targetTriple = getArg("--target") || detectHostTriple();

const info = TRIPLE_MAP[targetTriple];
if (!info) {
  console.error(`Unsupported target triple: ${targetTriple}`);
  console.error(`Supported: ${Object.keys(TRIPLE_MAP).join(", ")}`);
  process.exit(1);
}

const isWindows = info.platform === "win";
const sidecarName = `node-sidecar-${targetTriple}${isWindows ? ".exe" : ""}`;
const outputPath = join(BINARIES_DIR, sidecarName);

// A marker recording which Node version produced the sidecar sitting on disk.
// Before #1747 this check was size-only: any existing binary over the floor was
// accepted and the script exited 0 before the version was ever consulted, so
// bumping the pin was a silent no-op in every tree that already had a sidecar --
// the old binary got bundled while CI's drift check reported green against the
// constant. CI never saw it (fresh checkouts, and rust-cache scopes to
// ./src-tauri -> target rather than binaries/), which is exactly why it could
// persist. A MISSING marker counts as stale: that is the state every existing
// checkout is in the first time this runs, and treating it as "fine" would let
// the bug survive everywhere it currently lives.
const versionMarkerPath = `${outputPath}.version`;

// Node's own LICENSE (Node's terms plus those of everything it bundles: V8,
// ICU, OpenSSL, libuv, ...), extracted from the same verified archive. The
// desktop build ships it in THIRD_PARTY_NOTICES.txt via
// scripts/third-party-notices/generate.mjs, which refuses to run without it.
// A missing one counts as stale for the same reason a missing marker does:
// every tree that predates it would otherwise keep a sidecar with no licence.
const licencePath = join(BINARIES_DIR, `node-sidecar-${targetTriple}.LICENSE`);

// Validate existing binary — a truncated file from an interrupted build must be re-downloaded
if (existsSync(outputPath)) {
  const size = statSync(outputPath).size;
  const recorded = existsSync(versionMarkerPath)
    ? readFileSync(versionMarkerPath, "utf-8").trim()
    : null;
  const hasLicence = existsSync(licencePath);
  if (size >= MIN_SIDECAR_SIZE && recorded === nodeVersion && hasLicence) {
    console.log(
      `Sidecar already exists (v${recorded}, ${(size / 1e6).toFixed(1)}MB): ${outputPath}`,
    );
    process.exit(0);
  }
  if (size < MIN_SIDECAR_SIZE) {
    console.warn(`Existing sidecar is suspiciously small (${size} bytes) — re-downloading`);
  } else if (recorded === nodeVersion) {
    console.warn("Existing sidecar has no Node.js LICENSE beside it — re-downloading");
  } else {
    console.warn(
      `Existing sidecar is v${recorded ?? "unknown"}, want v${nodeVersion} — re-downloading`,
    );
  }
  unlinkSync(outputPath);
  try {
    unlinkSync(versionMarkerPath);
  } catch {
    /* no marker to remove */
  }
  rmSync(licencePath, { force: true });
}

mkdirSync(BINARIES_DIR, { recursive: true });

const archiveName = isWindows
  ? `node-v${nodeVersion}-win-${info.arch}.zip`
  : `node-v${nodeVersion}-${info.platform}-${info.arch}.tar.gz`;
const url = `https://nodejs.org/dist/v${nodeVersion}/${archiveName}`;
const archivePath = join(BINARIES_DIR, archiveName);

try {
  await download(url, archivePath);
  verifyCommittedChecksum(archivePath, archiveName, nodeVersion, targetTriple);
  await verifyChecksum(archivePath, archiveName, nodeVersion);

  if (isWindows) {
    extractZip(archivePath, nodeVersion, info, outputPath, licencePath);
  } else {
    extractTarGz(archivePath, nodeVersion, info, outputPath, licencePath);
  }

  writeFileSync(versionMarkerPath, `${nodeVersion}\n`);
  console.log(`Sidecar ready: ${outputPath} (v${nodeVersion})`);
} finally {
  try {
    unlinkSync(archivePath);
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn(`Could not clean up archive ${archivePath}: ${err.message}`);
    }
  }
}
