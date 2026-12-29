#!/usr/bin/env node
/**
 * CI smoke test: `tandem channel` in the BUILT bundle (dist/cli/index.js), the
 * only run of the shared SSE consumer from a built artifact.
 *
 * Every other spec of the shim and of `src/shared/sse-consumer.ts` runs from
 * source. A change to how tsup bundles the CLI's dynamic import could break the
 * built command, or start the shim twice (every event delivered twice), with
 * all of them green.
 *
 * Starts the shim against a dead port and asserts one startup line and one
 * first failed connection on stderr, and nothing on stdout, which is the MCP
 * wire (Critical Rule 3).
 *
 * Exits 0 on pass, 1 on failure. All diagnostics go to stderr.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const cliEntry = join(repoRoot, "dist/cli/index.js");
const WAIT_LIMIT_MS = 20_000;
/** After the first failure is seen, long enough for a second copy's lines. */
const SETTLE_MS = 1_500;

const log = (msg) => process.stderr.write(`[channel-smoke] ${msg}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = (text, re) => (text.match(re) ?? []).length;

const STARTING = /Tandem channel shim starting/g;
const FIRST_FAILURE = /SSE connection failed \(attempt 1\)/g;

if (!existsSync(cliEntry)) {
  log(`FAIL: built artifact missing, run \`npm run build\` first. Expected: ${cliEntry}`);
  process.exit(1);
}

// stdin stays an open pipe: the shim exits when its host closes it.
const child = spawn(process.execPath, [cliEntry, "channel"], {
  env: { ...process.env, TANDEM_URL: "http://127.0.0.1:1" },
  stdio: ["pipe", "pipe", "pipe"],
});
let stdout = "";
let stderr = "";
let exit = null;
child.stdout.on("data", (c) => {
  stdout += c;
});
child.stderr.on("data", (c) => {
  stderr += c;
});
child.on("error", (err) => {
  exit = `could not start: ${err.message}`;
});
child.on("exit", (code, signal) => {
  exit ??= `exited with ${signal ?? code}`;
});

const deadline = Date.now() + WAIT_LIMIT_MS;
while (!exit && Date.now() < deadline && count(stderr, FIRST_FAILURE) === 0) await sleep(100);
if (!exit) await sleep(SETTLE_MS);

const problems = [];
if (exit) problems.push(`the shim did not stay up: ${exit}`);
if (count(stderr, STARTING) !== 1)
  problems.push(`expected 1 startup line, got ${count(stderr, STARTING)}`);
if (count(stderr, FIRST_FAILURE) !== 1)
  problems.push(`expected 1 first failed connection, got ${count(stderr, FIRST_FAILURE)}`);
if (stdout !== "") problems.push(`stdout must stay empty, got: ${JSON.stringify(stdout)}`);

if (!exit) {
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGKILL");
  await gone;
}
if (problems.length > 0) {
  for (const p of problems) log(`FAIL: ${p}`);
  log(`stderr was:\n${stderr}`);
  process.exit(1);
}
log("PASS: started once, tried to connect, stdout empty.");
