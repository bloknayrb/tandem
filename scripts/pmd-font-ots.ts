/**
 * Runs OTS (the OpenType Sanitizer that Chromium uses) over every face the
 * font rebuild writes from Tandem's fixtures and from the fuzz batch, and
 * fails if OTS rejects one (ADR-063 rule 5: "CI fails a rebuilt face that a
 * pinned OTS build rejects"). Runs in CI's required `check-static` job, after
 * `pip install --require-hashes -r scripts/pmd-fonts/ots-requirements.txt`;
 * pinned there by tests/scripts/pmd-font-ots-wiring.test.ts.
 *
 * Usage: npx tsx scripts/pmd-font-ots.ts [python]   (default python3)
 *
 * The batch is the same as tests/server/pmd-font-fuzz.test.ts's (same faces,
 * same seeds). OTS needs a `name` table, which every rebuilt face has.
 *
 * OTS exits 0 when it drops a malformed optional table (a broken GPOS or
 * `kern`) and keeps the rest, which Chromium would then render without it, so
 * a face also fails unless OTS's output holds every table Tandem wrote.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { freshInstance } from "../src/server/file-io/pmd/fonts/hb-subset.js";
import { rebuildFace } from "../src/server/file-io/pmd/fonts/rebuild.js";
import { readDirectory } from "../src/server/file-io/pmd/fonts/sfnt.js";
import { distinctFaces, FUZZ_ROUNDS, mutate } from "../tests/helpers/pmd-font-fuzz.js";

const python = process.argv[2] ?? "python3";
const dir = mkdtempSync(path.join(tmpdir(), "pmd-ots-"));
const faces: { label: string; file: string }[] = [];
try {
  let n = 0;
  const add = (label: string, input: Uint8Array) => {
    freshInstance(); // as each file gets in the product
    const r = rebuildFace(input, "pmd-ots-0");
    if (!r.ok) return;
    const file = path.join(dir, `${n++}.ttf`);
    writeFileSync(file, r.face);
    faces.push({ label, file });
  };
  for (const { name, face } of distinctFaces()) {
    add(name, face);
    for (let seed = 1; seed <= FUZZ_ROUNDS; seed++) add(`${name} seed ${seed}`, mutate(face, seed));
  }
  const rejected: string[] = [];
  for (const { label, file } of faces) {
    try {
      // `-I`: isolated, so nothing beside the faces is imported as code.
      execFileSync(python, ["-I", "-m", "ots", file, `${file}.out`], { stdio: "pipe" });
      const dropped = droppedTables(file, `${file}.out`);
      if (dropped.length > 0) rejected.push(`${label}: OTS dropped ${dropped.join(", ")}`);
    } catch (e) {
      const err = (e as { stderr?: Buffer }).stderr?.toString().trim() ?? String(e);
      rejected.push(`${label}: ${err.split("\n")[0]}`);
    }
  }
  console.error(`OTS checked ${faces.length} rebuilt faces; ${rejected.length} rejected.`);
  for (const r of rejected) console.error(`  ${r}`);
  if (faces.length < 100) {
    console.error("Too few faces were rebuilt for this check to mean anything.");
    process.exitCode = 1;
  }
  if (rejected.length > 0) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}

/** Tables in the rebuilt face that OTS's sanitized copy no longer holds. */
function droppedTables(input: string, output: string): string[] {
  const kept = readDirectory(new Uint8Array(readFileSync(output)));
  return [...readDirectory(new Uint8Array(readFileSync(input))).keys()].filter((t) => !kept.has(t));
}
