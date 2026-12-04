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
// It prints binding NAMES to stderr and never a value: the alert topic and the
// addresses are private. wrangler.live.toml is gitignored.
//
// Every surprise throws rather than guessing, because a quietly wrong config
// deploys: a live binding of a type it cannot carry, a KV binding the tracked
// file does not declare, a tracked KV binding the live Worker lacks, or a
// value it cannot write as a TOML string.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Binding types left to Cloudflare: a deploy keeps secrets as they are.
 *  `plain_text` and `kv_namespace` are carried; any other type throws. */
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
 * @param {Array<{name: string, type: string, text?: string, namespace_id?: string}>} bindings
 *   `resources.bindings` from `wrangler versions view --json`
 * @returns {string} the filled config
 */
export function buildLiveToml(trackedToml, bindings) {
  const vars = new Map();
  const kv = new Map();
  for (const b of bindings) {
    if (b.type === "plain_text") vars.set(b.name, b.text);
    else if (b.type === "kv_namespace") kv.set(b.name, b.namespace_id);
    else if (!KEPT_BY_CLOUDFLARE.has(b.type)) {
      throw new Error(`${b.name}: binding type ${b.type} is not carried; add it by hand`);
    }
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
  const filled = buildLiveToml(tracked, bindings);
  for (const b of bindings) console.error(`${b.type}\t${b.name}`);
  process.stdout.write(filled);
}
