#!/usr/bin/env node
// Turn a LEDGER_KV backup export (ops §6) into the JSON array that
// `wrangler kv bulk put` takes. Reads the NDJSON on stdin, so the export
// itself never lands on disk:
//
//   npx wrangler@4.130.0 r2 object get <bucket>/ledger/<date>.ndjson --pipe --remote |
//     node scripts/ledger-restore.mjs "$OUT" [erased key ...]
//
// `$OUT` should be a `mktemp` path outside the repo; it holds every buyer's
// email until you delete it. Each erased key comes from the §7 erasure log:
// an `order:` key goes back with its email blanked (as "Erase by hand" step 1
// left it) and an `ack:` key is left out. Any other key named there is
// refused, so a mistyped log entry cannot pass silently.
//
// Nothing here prints a record: errors name a line number, never its text.

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * @param {string} ndjson the export's text
 * @param {{ erased?: Iterable<string>, nowS?: number }} [opts]
 * @returns {{ key: string, value: string, expiration?: number }[]}
 */
export function toBulkPut(ndjson, opts = {}) {
  const erased = new Set(opts.erased ?? []);
  for (const k of erased) {
    if (!k.startsWith("order:") && !k.startsWith("ack:")) {
      throw new Error(`erased keys must be order: or ack: keys (got a key starting "${k.split(":")[0]}:")`);
    }
  }
  // `kv bulk put` refuses an expiration less than 60 s ahead.
  const soon = (opts.nowS ?? Math.floor(Date.now() / 1000)) + 60;
  const out = [];
  const lines = ndjson.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      throw new Error(`line ${i + 1} is not JSON (did something else print to stdout?)`);
    }
    if (typeof e?.key !== "string" || !("value" in e)) {
      throw new Error(`line ${i + 1} is not a {"key","value"} export line`);
    }
    if (e.expiration !== undefined && !(e.expiration > soon)) continue;
    let value = e.value;
    if (erased.has(e.key)) {
      if (e.key.startsWith("ack:")) continue;
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`line ${i + 1}: erased key ${e.key} does not hold a record`);
      }
      value = { ...value, email: "", emailSent: true };
    }
    out.push({
      key: e.key,
      value: typeof value === "string" ? value : JSON.stringify(value),
      ...(e.expiration !== undefined ? { expiration: e.expiration } : {}),
    });
  }
  return out;
}

function main(argv) {
  const [outPath, ...erased] = argv;
  if (!outPath) {
    process.stderr.write("usage: node ledger-restore.mjs <out.json> [erased key ...] < export.ndjson\n");
    return 2;
  }
  const pairs = toBulkPut(readFileSync(0, "utf8"), { erased });
  writeFileSync(outPath, JSON.stringify(pairs), { mode: 0o600 });
  process.stderr.write(`${pairs.length} keys written\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : "failed"}\n`);
    process.exitCode = 1;
  }
}
