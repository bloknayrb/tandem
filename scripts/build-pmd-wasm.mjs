#!/usr/bin/env node
/**
 * Build the Portable Markdown layout engine (pmd-rs's `pmd-web` crate) as the
 * WebAssembly module Tandem lays `.pmd` pages out with, from the commit pinned
 * in `vendor/pmd-web/pin.json` (pmd-render page-layout plan, decision 4).
 *
 *   node scripts/build-pmd-wasm.mjs          build, write vendor/pmd-web/pmd.wasm, update the pin's sha256
 *   node scripts/build-pmd-wasm.mjs --check  build, and fail unless it matches the committed file
 *
 * It also writes `vendor/pmd-web/notices.json`: every crate compiled into the
 * module (normal dependencies of `pmd-web` for the wasm target) with the
 * licence texts it ships, which `scripts/third-party-notices/generate.mjs`
 * renders into the notices of every build that carries the module. A crate
 * whose files hold no full text of its licence fails here, unless
 * `scripts/third-party-notices/overrides/pmd-web/` has it.
 *
 * The build is reproducible: the toolchain is the one pmd-rs's own
 * `rust-toolchain.toml` pins, `--locked` holds every crate to its `Cargo.lock`,
 * and the two directories that differ between machines (the cargo home and
 * the clone) are remapped, so the panic-location strings they would leave in
 * the module are the same everywhere. `--max-memory` caps the module's linear
 * memory, which the worker's heap limit does not see.
 *
 * pmd-rs is a stranger's code and its build runs proc-macros on this machine:
 * run it only where no secret is in scope (CI's `pmd-wasm` job has none). A
 * change to the pin is a reviewed pull request that shows the pmd-rs diff,
 * never an automatic bump.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyOverrides,
  licenceCovered,
  readComponentTexts,
  readLicenceFiles,
  readOverrides,
} from "./third-party-notices/lib.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pinPath = path.join(root, "vendor/pmd-web/pin.json");
const wasmPath = path.join(root, "vendor/pmd-web/pmd.wasm");
const noticesPath = path.join(root, "vendor/pmd-web/notices.json");
const overridesPath = path.join(root, "scripts/third-party-notices/overrides/pmd-web");
const pin = JSON.parse(readFileSync(pinPath, "utf8"));
const check = process.argv.includes("--check");

/** The crates linked into pmd-web for wasm32, each with its licence texts. */
function crateNotices(dir) {
  const meta = JSON.parse(
    execFileSync(
      "cargo",
      [
        "metadata",
        "--format-version",
        "1",
        "--locked",
        "--filter-platform",
        "wasm32-unknown-unknown",
      ],
      { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    ),
  );
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const rootId = meta.packages.find((p) => p.name === "pmd-web").id;
  const seen = new Set([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    for (const dep of nodes.get(queue.shift())?.deps ?? []) {
      if (!dep.dep_kinds.some((k) => k.kind === null) || seen.has(dep.pkg)) continue;
      seen.add(dep.pkg);
      queue.push(dep.pkg);
    }
  }
  const found = [...seen].map((id) => {
    const p = packages.get(id);
    const crateDir = path.dirname(p.manifest_path);
    // pmd-rs's own crates carry the workspace's licence file, at its root.
    const files = p.source ? readComponentTexts(crateDir) : readLicenceFiles(dir);
    const texts = files.map(({ file, text, vendored }) => ({
      file,
      text,
      ...(vendored ? { vendored } : {}),
    }));
    const license = p.license ?? "UNKNOWN";
    return {
      name: p.name,
      version: p.version,
      license,
      repository: p.repository ?? (p.source ? "" : pin.repository),
      texts,
      own: !p.source,
    };
  });
  // A crate of pmd-rs that also holds someone else's data declares more licences
  // than the one file has. A registry's crate of the same name is another crate.
  applyOverrides(
    found.filter((c) => c.own),
    readOverrides(overridesPath),
    "pmd-web",
  );
  const crates = found.map(({ own: _own, ...c }) => c);
  const missing = crates
    .filter((c) => !licenceCovered(c.license, c.texts))
    .map((c) => `${c.name}@${c.version} (${c.license})`);
  if (missing.length > 0) {
    throw new Error(`crates in pmd.wasm ship no full licence text:\n  ${missing.join("\n  ")}`);
  }
  crates.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // The toolchain rustup builds with is the one pmd-rs's rust-toolchain.toml names.
  const channel = /^channel\s*=\s*"([^"]+)"/m.exec(
    readFileSync(path.join(dir, "rust-toolchain.toml"), "utf8"),
  )?.[1];
  if (!channel) throw new Error("pmd-rs's rust-toolchain.toml names no channel");
  const rustc = `rustc ${channel}`;
  return { crates, rustc };
}

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });
const dir = mkdtempSync(path.join(tmpdir(), "pmd-rs-"));
try {
  run("git", ["init", "-q", dir]);
  run("git", ["-C", dir, "fetch", "-q", "--depth=1", pin.repository, pin.commit]);
  run("git", ["-C", dir, "checkout", "-q", "FETCH_HEAD"]);
  // The spec pmd-rs implements must be the one Tandem reads.
  const spec = execFileSync("git", ["-C", dir, "ls-tree", "HEAD", "spec"], { encoding: "utf8" });
  if (!spec.includes(pin.specCommit)) {
    throw new Error(`pmd-rs ${pin.commit} implements spec ${spec.trim()}, not ${pin.specCommit}`);
  }
  const cargoHome = process.env.CARGO_HOME ?? path.join(homedir(), ".cargo");
  // Encoded (joined by 0x1f), not RUSTFLAGS: cargo splits that on spaces, so
  // a temp or cargo-home path with a space in it (C:\Users\Jane Doe\...)
  // would break the remap and with it the reproducible hash.
  const rustflags = [
    `--remap-path-prefix=${cargoHome}=/cargo`,
    `--remap-path-prefix=${dir}=/pmd-rs`,
    "-C",
    `link-arg=--max-memory=${pin.maxMemoryBytes}`,
  ].join("\x1f");
  run(
    "cargo",
    ["build", "-p", "pmd-web", "--target", "wasm32-unknown-unknown", "--release", "--locked"],
    { cwd: dir, env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: rustflags } },
  );
  const built = path.join(dir, "target/wasm32-unknown-unknown/release/pmd_web.wasm");
  const sha256 = createHash("sha256").update(readFileSync(built)).digest("hex");
  const notices = `${JSON.stringify({ wasmSha256: sha256, ...crateNotices(dir) }, null, 2)}\n`;
  if (check) {
    if (sha256 !== pin.sha256) {
      throw new Error(`built ${sha256}, but vendor/pmd-web/pin.json says ${pin.sha256}`);
    }
    if (notices !== readFileSync(noticesPath, "utf8")) {
      throw new Error("vendor/pmd-web/notices.json does not match the crates this build links");
    }
    console.log(`pmd.wasm reproduces: ${sha256}`);
  } else {
    // Its bytes only, in a new file: cargo marks what it builds as a program.
    rmSync(wasmPath, { force: true });
    writeFileSync(wasmPath, readFileSync(built));
    writeFileSync(noticesPath, notices);
    writeFileSync(pinPath, `${JSON.stringify({ ...pin, sha256 }, null, 2)}\n`);
    console.log(`wrote vendor/pmd-web/pmd.wasm: ${sha256}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
