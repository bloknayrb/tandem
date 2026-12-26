#!/usr/bin/env node
/**
 * Checks that `vendor/harfbuzz-subset/harfbuzz-subset.wasm` is the file its
 * pin names: the npm tarball is downloaded, held to the pin's `integrity`,
 * and the pinned file inside it must hash to the pin's `sha256`, as must the
 * vendored copy (ADR-063 rule 5). Run in CI's check-static job; it needs the
 * npm registry and nothing else.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const root = path.resolve(import.meta.dirname, "../..");
const dir = path.join(root, "vendor/harfbuzz-subset");
const pin = JSON.parse(readFileSync(path.join(dir, "pin.json"), "utf8"));

const fail = (message) => {
  console.error(`harfbuzz pin: ${message}`);
  process.exit(1);
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The bytes of `name` in an uncompressed tar archive. */
function untar(tar, name) {
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    const entry = header.subarray(0, 100).toString("latin1").replace(/\0.*$/s, "");
    if (!entry) break;
    const size = Number.parseInt(header.subarray(124, 136).toString("latin1").trim() || "0", 8);
    if (entry === name) return tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

if (sha256(readFileSync(path.join(dir, "harfbuzz-subset.wasm"))) !== pin.sha256) {
  fail("the vendored file does not match pin.json's sha256");
}
const response = await fetch(pin.tarball);
if (!response.ok) fail(`downloading ${pin.tarball} answered ${response.status}`);
const tarball = Buffer.from(await response.arrayBuffer());
const [algorithm, expected] = pin.integrity.split("-");
if (createHash(algorithm).update(tarball).digest("base64") !== expected) {
  fail("the tarball does not match pin.json's integrity");
}
const file = untar(gunzipSync(tarball), `package/${pin.file}`);
if (!file) fail(`the tarball has no ${pin.file}`);
if (sha256(file) !== pin.sha256) fail(`the tarball's ${pin.file} does not match pin.json's sha256`);
console.error(`harfbuzz pin: ${pin.package} ${pin.version} ${pin.file} matches.`);
