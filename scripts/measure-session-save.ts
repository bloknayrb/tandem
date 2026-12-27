/**
 * Measures what the 60-second session save costs (tech-debt plan step B1,
 * `docs/plans/2026-12-27-tech-debt.md`; results in `docs/perf-gate-results.md`).
 *
 *   npx tsx scripts/measure-session-save.ts
 *
 * For each document shape it runs `saveSession` the way the auto-save pass
 * does (one document after another, awaited) and reports:
 *   - the wall time of one pass over N tabs,
 *   - the longest stretch the event loop was blocked during it,
 *   - the bytes one pass writes, and so the bytes an idle hour writes.
 *
 * It writes only inside a throwaway app-data directory, which it removes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import * as Y from "yjs";

// No TANDEM_* setting of the caller's shell changes what a session record holds.
for (const key of Object.keys(process.env)) if (key.startsWith("TANDEM_")) delete process.env[key];
const appData = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-measure-save-"));
process.env.TANDEM_APP_DATA_DIR = appData;

const { loadMarkdown } = await import("../src/server/file-io/markdown.js");
const { saveSession } = await import("../src/server/session/manager.js");
const { MAX_UNWRITTEN_MS } = await import("../src/server/session/save-skip.js");
const { Y_MAP_ANNOTATIONS } = await import("../src/shared/constants.js");

const PARAGRAPH =
  "The quick brown fox jumps over the lazy dog, and then **does it again** with a [link](https://example.com) and some `code` for good measure.\n\n";

function markdownOf(bytes: number): string {
  let out = "# Measured document\n\n";
  let section = 0;
  while (out.length < bytes) {
    if (out.length % (40 * PARAGRAPH.length) < PARAGRAPH.length)
      out += `## Section ${++section}\n\n`;
    out += PARAGRAPH;
  }
  return out;
}

function documentOf(bytes: number, comments: number): Y.Doc {
  const doc = new Y.Doc();
  // Yjs picks a random client id and writes it into every item, in 1 to 5 bytes.
  // A fixed id of the usual length (15 in 16 random ids take 5) makes the byte
  // counts repeat from run to run.
  doc.clientID = 0x9000_0000;
  loadMarkdown(doc, markdownOf(bytes));
  const map = doc.getMap(Y_MAP_ANNOTATIONS);
  doc.transact(() => {
    for (let i = 0; i < comments; i++) {
      map.set(`ann_measure_${i}`, {
        id: `ann_measure_${i}`,
        author: i % 2 ? "claude" : "user",
        type: "comment",
        range: { from: 20 + i * 40, to: 30 + i * 40 },
        content:
          "A comment of ordinary length about this passage, with a suggestion to tighten it.",
        status: "pending",
        timestamp: 1_700_000_000_000 + i,
      });
    }
  }, "measure");
  return doc;
}

interface Row {
  size: string;
  comments: number;
  tabs: number;
  passMs: number;
  blockedMs: number;
  passBytes: number;
  /** One 60-second pass over the same unchanged documents, which skips them. */
  idlePassMs: number;
}

async function measure(
  sizeLabel: string,
  bytes: number,
  comments: number,
  tabs: number,
): Promise<Row> {
  const docs = Array.from({ length: tabs }, (_, i) => ({
    file: path.join(appData, `doc-${sizeLabel}-${comments}-${tabs}-${i}.md`),
    doc: documentOf(bytes, comments),
  }));
  const pass = async () => {
    for (const { file, doc } of docs) await saveSession(file, "md", doc, { stillOpen: () => true });
  };
  await pass(); // warm: directory creation, first-write costs
  const passes: number[] = [];
  const blocked: number[] = [];
  for (let run = 0; run < 3; run++) {
    const loop = monitorEventLoopDelay({ resolution: 1 });
    loop.enable();
    const start = performance.now();
    await pass();
    passes.push(performance.now() - start);
    loop.disable();
    blocked.push(loop.max / 1e6);
  }
  // The 60-second pass asks to skip a document whose session is current.
  const sessionsDir = path.join(appData, "sessions");
  const stamps = () =>
    fs
      .readdirSync(sessionsDir)
      .map((name) => fs.statSync(path.join(sessionsDir, name)).mtimeMs)
      .join();
  const before = stamps();
  const idleStart = performance.now();
  for (const { file, doc } of docs) {
    await saveSession(file, "md", doc, { stillOpen: () => true, skipIfUnchanged: true });
  }
  const idlePassMs = performance.now() - idleStart;
  // The pass must have skipped every document, or the last columns describe nothing.
  if (stamps() !== before)
    throw new Error(`${sizeLabel}/${comments}/${tabs}: the idle pass rewrote a session`);
  const sessions = path.join(appData, "sessions");
  const sizes = fs
    .readdirSync(sessions)
    .map((name) => fs.statSync(path.join(sessions, name)))
    .filter((stat) => stat.isFile())
    .map((stat) => stat.size);
  // Every tab holds the same document, so anything but N files of one size (a byte
  // or two apart, for the path each holds) is a miscount.
  if (sizes.length !== tabs || Math.max(...sizes) - Math.min(...sizes) > 16)
    throw new Error(
      `${sizeLabel}/${comments}/${tabs}: expected ${tabs} equal session files, found ${sizes.join(", ")}`,
    );
  const passBytes = sizes.reduce((sum, size) => sum + size, 0);
  for (const name of fs.readdirSync(sessions))
    fs.rmSync(path.join(sessions, name), { force: true });
  for (const { doc } of docs) doc.destroy();
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  return {
    size: sizeLabel,
    comments,
    tabs,
    passMs: median(passes),
    blockedMs: median(blocked),
    passBytes,
    idlePassMs,
  };
}

const SIZES: [string, number][] = [
  ["10 KB", 10_000],
  ["1 MB", 1_000_000],
  ["10 MB", 10_000_000],
];
const rows: Row[] = [];
try {
  for (const [label, bytes] of SIZES) {
    for (const comments of [0, 200]) {
      for (const tabs of [1, 5, 20]) {
        if (bytes === 10_000_000 && tabs > 5) continue; // 20 tabs of 10 MB is not a real session
        rows.push(await measure(label, bytes, comments, tabs));
      }
    }
  }
} finally {
  fs.rmSync(appData, { recursive: true, force: true });
}

/** An unchanged document is rewritten on the first pass past the cap (`session/save-skip.ts`). */
const IDLE_WRITES_PER_HOUR = 60 / Math.ceil(MAX_UNWRITTEN_MS / 60_000);
const mb = (n: number) => (n / 1e6).toFixed(n < 1e6 ? 2 : 1);
console.log(
  `node ${process.version}, ${os.platform()} ${os.arch()}, ${os.cpus()[0]?.model ?? "?"}`,
);
console.log(
  "| Document | Comments | Tabs | One pass | Longest block | Written per pass | Idle hour, every pass written | Idle pass, skipped | Idle hour, with the skip |",
);
console.log("|---|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  console.log(
    `| ${r.size} | ${r.comments} | ${r.tabs} | ${r.passMs.toFixed(1)} ms | ${r.blockedMs.toFixed(1)} ms | ${mb(r.passBytes)} MB | ${mb(r.passBytes * 60)} MB | ${r.idlePassMs.toFixed(1)} ms | ${mb(r.passBytes * IDLE_WRITES_PER_HOUR)} MB |`,
  );
}
