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

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Fill the production half of the tracked wrangler.toml with the live
 * version's plain-text vars and KV namespace ids. The sandbox env and the
 * comment block above it are dropped; `[triggers]` (the daily cron the
 * Worker's `scheduled` handler needs) and `[observability]` are kept as
 * tracked.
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
  }
  if (vars.size === 0) throw new Error("the live version has no plain-text vars");
  if (kv.size === 0) throw new Error("the live version has no KV namespaces");

  const src = trackedToml.split(/\r?\n/);
  const cut = src.findIndex((l) => l.trim().startsWith("[env.sandbox"));
  if (cut === -1) throw new Error("no [env.sandbox...] section in the tracked config");
  let end = cut;
  while (end > 0 && src[end - 1].trimStart().startsWith("#")) end -= 1;

  const out = [];
  let section = "";
  for (const line of src.slice(0, end)) {
    const t = line.trim();
    if (t.startsWith("[")) section = t;
    // Tracked [vars] entries are placeholders or defaults; the live set
    // replaces them whole, so a var added on Cloudflare is kept and one only
    // the tracked file names is not invented.
    if (section === "[vars]" && t.includes("=") && !t.startsWith("#")) continue;
    out.push(line);
    if (t === "[vars]") {
      for (const name of [...vars.keys()].sort()) {
        // A JSON string is a valid TOML basic string.
        out.push(`${name} = ${JSON.stringify(vars.get(name))}`);
      }
    }
  }

  for (const [name, id] of kv) {
    const placeholder = `id = "REPLACE_WITH_${name}_NAMESPACE_ID"`;
    const hits = out.flatMap((l, i) => (l.trim() === placeholder ? [i] : []));
    if (hits.length !== 1) {
      throw new Error(`expected one ${placeholder} line, found ${hits.length}`);
    }
    out[hits[0]] = `id = ${JSON.stringify(id)}`;
  }

  const left = out.filter((l) => !l.trimStart().startsWith("#") && l.includes("REPLACE_WITH"));
  if (left.length > 0) throw new Error(`placeholders left: ${left.length}`);
  return `${out.join("\n")}\n`;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const version = JSON.parse(readFileSync(0, "utf8"));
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
