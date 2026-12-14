#!/usr/bin/env node
// Turn a LEDGER_KV backup export (ops §6) into the JSON array that
// `wrangler kv bulk put` takes. Reads the NDJSON on stdin, so the export
// itself never lands on disk:
//
//   set -o pipefail
//   npx wrangler@4.130.0 r2 object get <bucket>/ledger/<date>.ndjson --pipe --remote |
//     node scripts/ledger-restore.mjs "$OUT" [erased key ...]
//
// `$OUT` should be a `mktemp` path outside the repo; it holds every buyer's
// email until you delete it. Each erased key comes from the §7 erasure log and
// goes back as "Erase by hand" left it: an `order:` key with its email blanked
// and any legacy `name` removed (step 1), an `ack:` key with a value of only a date and a reason code
// (step 2). A key that is neither `order:` nor `ack:` is refused. An erased key
// the export does not hold gets a warning on stderr, not an error: an order
// newer than the export is legitimately absent, but so is a mistyped id, so
// check each warning against the erasure log.
//
// Nothing here prints a record: errors name a line number and warnings a key,
// never a value.

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// §5b step 5's shape: a date and a reason code, nothing else.
const ACK_SAFE = /^\d{4}-\d{2}-\d{2} [a-z0-9-]+$/;

/** The value an erased `ack:` key is restored with: kept when it is already
 *  only a date and a reason code, else its leading date (or today's) with the
 *  reason code `erased`.
 * @param {unknown} value @param {number} nowS */
export function erasedAckValue(value, nowS) {
  if (typeof value === "string" && ACK_SAFE.test(value)) return value;
  const lead = typeof value === "string" ? /^(\d{4}-\d{2}-\d{2})\b/.exec(value) : null;
  const date = lead ? lead[1] : new Date(nowS * 1000).toISOString().slice(0, 10);
  return `${date} erased`;
}

/**
 * @param {string} ndjson the export's text
 * @param {{ erased?: Iterable<string>, nowS?: number, warn?: (msg: string) => void }} [opts]
 * @returns {{ key: string, value: string, expiration?: number }[]}
 */
export function toBulkPut(ndjson, opts = {}) {
  const erased = new Set(opts.erased ?? []);
  for (const k of erased) {
    if (!k.startsWith("order:") && !k.startsWith("ack:")) {
      throw new Error(`erased keys must be order: or ack: keys (got a key starting "${k.split(":")[0]}:")`);
    }
  }
  const nowS = opts.nowS ?? Math.floor(Date.now() / 1000);
  // `kv bulk put` refuses an expiration less than 60 s ahead.
  const soon = nowS + 60;
  const seen = new Set();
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
    if (erased.has(e.key)) seen.add(e.key);
    if (e.expiration !== undefined && !(e.expiration > soon)) continue;
    let value = e.value;
    if (erased.has(e.key)) {
      if (e.key.startsWith("ack:")) {
        value = erasedAckValue(value, nowS);
      } else {
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          throw new Error(`line ${i + 1}: erased key ${e.key} does not hold a record`);
        }
        // A record written before 2026-10-20 (#2250) may still carry the
        // buyer's `name`. Drop it by denylist, as worker.ts `writeOrder` does,
        // so a field added later (`version`, `lines`) is never lost here.
        const { name: _legacyName, ...rest } = value;
        value = { ...rest, email: "", emailSent: true };
      }
    }
    out.push({
      key: e.key,
      value: typeof value === "string" ? value : JSON.stringify(value),
      ...(e.expiration !== undefined ? { expiration: e.expiration } : {}),
    });
  }
  const warn = opts.warn ?? (() => {});
  for (const k of erased) {
    if (!seen.has(k)) {
      warn(`warning: erased key ${k} is not in this export (newer than the export, or mistyped?)`);
    }
  }
  return out;
}

function main(argv) {
  const [outPath, ...erased] = argv;
  if (!outPath) {
    process.stderr.write("usage: node ledger-restore.mjs <out.json> [erased key ...] < export.ndjson\n");
    return 2;
  }
  const text = readFileSync(0, "utf8");
  const pairs = toBulkPut(text, {
    erased,
    warn: (msg) => process.stderr.write(`${msg}\n`),
  });
  writeFileSync(outPath, JSON.stringify(pairs), { mode: 0o600 });
  // Every export line becomes a key except an expired one. The lines read can
  // only show what arrived, so ops §6 compares them with the `records` count in
  // that day's `backup-written` log line: fewer means a truncated download.
  const read = text.split("\n").filter((l) => l.trim()).length;
  process.stderr.write(`${pairs.length} keys written from ${read} export lines (${read - pairs.length} expired)\n`);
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
