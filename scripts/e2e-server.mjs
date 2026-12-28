// Playwright webServer launcher for the E2E backend.
//
// Exists so the isolated app-data dir (TANDEM_APP_DATA_DIR) is wiped exactly
// once per server START, not at config evaluation: Playwright re-imports
// playwright.config.ts in every worker process (and on --list / UI-mode
// refreshes), so a config-level rmSync would re-fire mid-run underneath the
// live server.
//
// Why the dir must be RESET per run, not just isolated: durable annotation
// envelopes accumulate there across runs (closing a doc never deletes its
// envelope), and the content-hash rename recovery (#313/#318) resurrects any
// leftover whose content matches a new fixture — every `sample.md` fixture
// has identical content, so a single envelope left by a past failed run
// cascades "expected 1 annotation card, received N" failures through the
// whole suite, self-feeding on each retry.
//
// Usage: node scripts/e2e-server.mjs <server-entry> [args...]
// The remaining argv is run under this same Node binary, followed by
// `--tandem-e2e-harness`.
//
// Why that argument (#2410, ADR-039 V15): a release build of the server ignores
// TANDEM_MODELS_DEV_ORIGIN (the development allowance) unless its argv carries
// it, and CI's E2E backend IS the built server, whose Models specs need the
// allowance. No shipped launcher passes it; this one adds it only after its
// app-data check has passed. A server run from source (tsx) honours the
// variable either way. Must match `E2E_HARNESS_ARGV_FLAG` in
// src/server/models/dev-allowance-build.ts; kept a literal, like the basename
// below, and the wiring test keeps the two equal.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";

// Refuse to recursively delete anything that isn't one of the two E2E-scoped
// dirs — this script only ever runs via playwright.config.ts or the page-editing
// suite's tests/pmd-edit/playwright.config.ts, each of which sets the var.
// Resolve before checking so `..` segments or a coincidental substring
// elsewhere in the path can't smuggle the wipe outside its scope.
// Deliberately a literal, NOT an import from scripts/e2e-paths.ts: this check
// exists to re-validate the dir independently before wiping it, and that
// independence is what keeps a bad import from becoming a bad `rm`. Must match
// `E2E_APP_DATA_BASENAME` there. (Same shape as tests/perf/perf-server.mjs.)
// The second name is the page-editing suite's (`PMD_EDIT_APP_DATA_BASENAME`).
const E2E_APP_DATA_BASENAME = "tandem-e2e-data";
const PMD_EDIT_APP_DATA_BASENAME = "tandem-pmd-edit-data";
const dir = process.env.TANDEM_APP_DATA_DIR;
const resolved = dir ? path.resolve(dir) : null;
const base = resolved ? path.basename(resolved) : null;
if (!resolved || (base !== E2E_APP_DATA_BASENAME && base !== PMD_EDIT_APP_DATA_BASENAME)) {
  console.error(
    `[e2e-server] refusing to wipe unexpected TANDEM_APP_DATA_DIR: ${dir ?? "(unset)"}`,
  );
  process.exit(1);
}
rmSync(resolved, { recursive: true, force: true });

const E2E_HARNESS_ARGV_FLAG = "--tandem-e2e-harness";
const child = spawn(process.execPath, [...process.argv.slice(2), E2E_HARNESS_ARGV_FLAG], {
  stdio: "inherit",
});
child.on("error", (err) => {
  console.error("[e2e-server] failed to spawn server:", err);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
