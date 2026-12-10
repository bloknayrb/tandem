#!/usr/bin/env node
// Rebuild the live Worker's filled-in wrangler config from what Cloudflare
// reports, for a redeploy.
//
// Why this exists: the tracked wrangler.toml holds only placeholders, and the
// live Worker's real values (KV ids, price id, addresses, the private alert
// topic) exist only on Cloudflare. Deploying the tracked file strips the live
// vars or makes every webhook 503. A saved private copy would go stale the
// moment a value changes on Cloudflare, so the config is rebuilt from the
// live version each time instead. README "Redeploy" has the steps.
//
// Usage (from infra/license-issuance-worker):
//   npx wrangler@4.130.0 versions view <version-id> --name tandem-license-issuance --json \
//     | node scripts/live-toml.mjs > wrangler.live.toml
//
// An R2 binding the tracked file declares but the live Worker does not have
// yet (its first deploy) needs its bucket named: add `--r2 BINDING=<bucket>`.
//
// It prints binding NAMES to stderr and never a value: the alert topic and the
// addresses are private. wrangler.live.toml is gitignored.
//
// Every surprise throws rather than guessing, because a quietly wrong config
// deploys: a live binding of a type it cannot carry, a KV or R2 binding the
// tracked file does not declare, a tracked KV binding the live Worker lacks, a
// tracked R2 binding with no bucket from either side, or a value it cannot
// write as a TOML string.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Binding types left to Cloudflare: a deploy keeps secrets as they are.
 *  `plain_text`, `kv_namespace` and `r2_bucket` are carried; any other type
 *  throws. */
const KEPT_BY_CLOUDFLARE = new Set(["secret_text"]);

/** A TOML basic string. JSON's escaping is TOML's except that JSON leaves
 *  DEL (0x7f) raw and can emit a lone surrogate, both of which TOML forbids;
 *  a config value holding either is a mistake, so refuse it. */
function tomlString(name, value) {
  if (typeof value !== "string") throw new Error(`${name}: value is not a string`);
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c === 0x7f) throw new Error(`${name}: value holds DEL`);
    if (c >= 0xd800 && c <= 0xdfff) {
      const pair =
        c <= 0xdbff &&
        i + 1 < value.length &&
        value.charCodeAt(i + 1) >= 0xdc00 &&
        value.charCodeAt(i + 1) <= 0xdfff;
      if (!pair) throw new Error(`${name}: value holds a lone surrogate`);
      i += 1;
    }
  }
  return JSON.stringify(value);
}

/** The table name of a header line (`[a.b]` or `[[a]]`), or null. */
function tableOf(trimmed) {
  if (!trimmed.startsWith("[")) return null;
  const close = trimmed.indexOf("]");
  if (close === -1) return null;
  return trimmed.slice(0, close).replace(/^\[+/, "").trim();
}

/**
 * Fill the production part of the tracked wrangler.toml with the live
 * version's plain-text vars and KV namespace ids. Every `env.*` table (the
 * sandbox) is dropped wherever it sits; every other table is kept as tracked,
 * which includes `[triggers]` (the daily cron the `scheduled` handler needs),
 * `[observability]` and `compatibility_date`: those come from the repo, not
 * from Cloudflare.
 *
 * @param {string} trackedToml the tracked wrangler.toml
 * @param {Array<{name: string, type: string, text?: string, namespace_id?: string, bucket_name?: string}>} bindings
 *   `resources.bindings` from `wrangler versions view --json`
 * @param {Record<string, string>} [newR2] bucket names for tracked R2 bindings
 *   the live Worker does not have yet (`--r2 NAME=bucket`). A name the live
 *   Worker already binds must match it.
 * @returns {string} the filled config
 */
export function buildLiveToml(trackedToml, bindings, newR2 = {}) {
  const vars = new Map();
  const kv = new Map();
  const r2 = new Map();
  for (const b of bindings) {
    if (b.type === "plain_text") {
      // The alert URL carries an ntfy token (#2710). Copied into [vars] it would
      // be printed by the dry run and written to wrangler.live.toml, so a live
      // plain var of that name is refused: make it a secret first.
      if (b.name === "ALERT_WEBHOOK_URL") {
        throw new Error(
          "ALERT_WEBHOOK_URL is a plain var on the live Worker; make it a secret (dashboard or `wrangler secret put`) before rebuilding",
        );
      }
      vars.set(b.name, b.text);
    }
    else if (b.type === "kv_namespace") kv.set(b.name, b.namespace_id);
    else if (b.type === "r2_bucket") {
      // Only name and bucket are carried. A jurisdiction (or any other key)
      // would be dropped, binding the same name to the wrong bucket, so refuse.
      const extra = Object.keys(b).filter((k) => !["name", "type", "bucket_name"].includes(k));
      if (extra.length > 0) {
        throw new Error(`${b.name}: R2 binding carries ${extra.join(", ")}; add it by hand`);
      }
      r2.set(b.name, b.bucket_name);
    }
    else if (!KEPT_BY_CLOUDFLARE.has(b.type)) {
      throw new Error(`${b.name}: binding type ${b.type} is not carried; add it by hand`);
    }
  }
  for (const [name, bucket] of Object.entries(newR2)) {
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
      throw new Error(`--r2 ${name}: ${JSON.stringify(bucket)} is not an R2 bucket name`);
    }
    if (r2.has(name) && r2.get(name) !== bucket) {
      throw new Error(`--r2 ${name}: the live Worker already binds another bucket; drop the flag`);
    }
    r2.set(name, bucket);
  }
  if (vars.size === 0) throw new Error("the live version has no plain-text vars");
  if (kv.size === 0) throw new Error("the live version has no KV namespaces");
  // The output deploys under the tracked production name, so the input must
  // be the production Worker: the sandbox's vars and KV ids would otherwise
  // land on production.
  if (vars.get("TANDEM_ISSUANCE_ENV") !== "production") {
    throw new Error("the live version is not production (TANDEM_ISSUANCE_ENV); this script rebuilds production only");
  }
  const sandboxVars = [...vars.keys()].filter((n) => n.startsWith("SANDBOX_"));
  if (sandboxVars.length > 0) throw new Error(`the live version has sandbox vars: ${sandboxVars.join(", ")}`);

  const src = trackedToml.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));

  // Pass 1: keep everything outside env.* tables; rewrite [vars].
  for (const name of vars.keys()) {
    // A bare key only: a dot would make a dotted key, which deploys as a JSON
    // binding under another name.
    if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`var name ${JSON.stringify(name)} is not a bare key`);
  }

  const out = [];
  let table = "";
  let varsHeaders = 0;
  const trackedVars = [];
  for (const line of src) {
    const t = line.trim();
    const header = tableOf(t);
    if (header !== null) table = header;
    if (table === "env" || table.startsWith("env.")) continue;
    if (table === "vars" && header === null && t.includes("=") && !t.startsWith("#")) {
      trackedVars.push(t.split("=")[0].trim());
      continue;
    }
    out.push(line);
    if (header === "vars") {
      varsHeaders += 1;
      for (const name of [...vars.keys()].sort()) out.push(`${name} = ${tomlString(name, vars.get(name))}`);
    }
  }
  // Vars written any other way (dotted keys, an inline table) would pass
  // through unfilled; only the [vars] table form is supported.
  if (varsHeaders !== 1) throw new Error(`expected one [vars] table, found ${varsHeaders}`);
  // A var the repo now declares but the live Worker lacks (new code, or one
  // never set) would be dropped here; it needs a value from the operator.
  const missing = trackedVars.filter((n) => !vars.has(n));
  if (missing.length > 0) {
    throw new Error(`tracked vars not on the live Worker: ${missing.join(", ")}; set them on Cloudflare first`);
  }

  // Pass 2: each [[kv_namespaces]] block gets the live id of ITS binding.
  const filled = new Set();
  for (let i = 0; i < out.length; i += 1) {
    if (out[i].trim() !== "[[kv_namespaces]]") continue;
    let end = i + 1;
    while (end < out.length && tableOf(out[end].trim()) === null) end += 1;
    const block = out.slice(i + 1, end);
    const keyOf = (l) => l.split("=")[0].trim();
    const bindingLine = block.find((l) => keyOf(l) === "binding");
    const name = bindingLine ? JSON.parse(bindingLine.split("=")[1].trim()) : null;
    if (!name || !kv.has(name)) {
      throw new Error(`tracked KV binding ${name ?? "(unnamed)"} is not on the live Worker`);
    }
    const idAt = block.findIndex((l) => keyOf(l) === "id");
    if (idAt === -1) throw new Error(`tracked KV binding ${name} has no id line`);
    out[i + 1 + idAt] = `id = ${tomlString(name, kv.get(name))}`;
    filled.add(name);
  }
  for (const name of kv.keys()) {
    if (!filled.has(name)) throw new Error(`live KV binding ${name} is not declared in wrangler.toml`);
  }

  // Pass 3: each [[r2_buckets]] block gets the bucket of ITS binding, from the
  // live Worker or, on the binding's first deploy, from --r2.
  const filledR2 = new Set();
  for (let i = 0; i < out.length; i += 1) {
    if (out[i].trim() !== "[[r2_buckets]]") continue;
    let end = i + 1;
    while (end < out.length && tableOf(out[end].trim()) === null) end += 1;
    const block = out.slice(i + 1, end);
    const keyOf = (l) => l.split("=")[0].trim();
    const bindingLine = block.find((l) => keyOf(l) === "binding");
    const name = bindingLine ? JSON.parse(bindingLine.split("=")[1].trim()) : null;
    if (!name || !r2.has(name)) {
      throw new Error(
        `tracked R2 binding ${name ?? "(unnamed)"} is not on the live Worker; for its first deploy pass --r2 ${name ?? "NAME"}=<bucket>`,
      );
    }
    const at = block.findIndex((l) => keyOf(l) === "bucket_name");
    if (at === -1) throw new Error(`tracked R2 binding ${name} has no bucket_name line`);
    out[i + 1 + at] = `bucket_name = ${tomlString(name, r2.get(name))}`;
    filledR2.add(name);
  }
  for (const name of r2.keys()) {
    if (!filledR2.has(name)) throw new Error(`R2 binding ${name} is not declared in wrangler.toml`);
  }

  const left = out.filter((l) => !l.trimStart().startsWith("#") && l.includes("REPLACE_WITH"));
  // A live value still holding a placeholder is refused too: set it on
  // Cloudflare (or remove it) before redeploying. Keys only, never values.
  if (left.length > 0) {
    throw new Error(`placeholders left in: ${left.map((l) => l.split("=")[0].trim()).join(", ")}`);
  }
  return `${out.join("\n")}\n`;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let version;
  try {
    version = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    // The parser's own message quotes the input, which may hold values.
    console.error("stdin is not JSON: pipe `wrangler versions view --json` into this script");
    process.exit(1);
  }
  const bindings = version?.resources?.bindings;
  if (!Array.isArray(bindings)) {
    console.error("stdin is not `wrangler versions view --json` output");
    process.exit(1);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const tracked = readFileSync(path.join(here, "..", "wrangler.toml"), "utf8");
  const newR2 = {};
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const m = args[i] === "--r2" ? /^([A-Za-z0-9_]+)=(.+)$/.exec(args[i + 1] ?? "") : null;
    if (!m) {
      console.error("usage: ... | node scripts/live-toml.mjs [--r2 BINDING=<bucket>]...");
      process.exit(1);
    }
    if (Object.hasOwn(newR2, m[1])) {
      console.error(`--r2 ${m[1]} given twice`);
      process.exit(1);
    }
    newR2[m[1]] = m[2];
    i += 1;
  }
  let filled;
  try {
    filled = buildLiveToml(tracked, bindings, newR2);
  } catch (e) {
    // Its messages name bindings and keys, never a live value.
    console.error(e.message);
    process.exit(1);
  }
  for (const b of bindings) console.error(`${b.type}\t${b.name}`);
  process.stdout.write(filled);
}
