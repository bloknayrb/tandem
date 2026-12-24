/**
 * The AI's colours and unfinished direct-edit reviews of closed files (#1517).
 *
 * Closing a tab deletes its session, and the file has nowhere to say who wrote
 * what, so a small record is kept beside the sessions, one per file. The file
 * stays the only source of its text: the record only says which lines had which
 * colours, by a hash of each line, so a line another program changed simply
 * loses its colour. What an AI's edit removed is text, though, so edits still
 * waiting for review are kept no longer than a session is.
 *
 * Nothing here can fail an open or a close: every error is logged.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { diffArrays } from "diff";
import type * as Y from "yjs";
import { SESSION_MAX_AGE } from "../../shared/constants.js";
import { MAX_DIRECT_EDITS, readDirectEdit } from "../../shared/direct-edits/record.js";
import { withInternal } from "../../shared/origins.js";
import type { SessionData } from "../../shared/types.js";
import { docHash } from "../annotations/doc-hash.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { atomicWrite, runSerialized } from "../file-io/index.js";
import { PRIVATE_FILE_MODE } from "../file-io/private-dir.js";
import { reapOrphanedTemps } from "../file-io/reaper.js";
import { extractText } from "../mcp/document-model.js";
import { SESSION_DIR } from "../platform.js";
import { decodeSessionToScratchDoc } from "../session/manager.js";
import {
  type AuthorSpan,
  applyAttribution,
  type CapturedEdit,
  captureAttribution,
  writeAttribution,
} from "./attribution.js";
import type { OpenDoc } from "./registry.js";
import { MAX_DIFF_WORK } from "./reload-remap.js";

const closedDir = (): string => path.join(SESSION_DIR, "closed");
const RECORD_NAME = /^[0-9a-f]{64}\.json$/;
const COLOURS_MAX_AGE = 365 * 24 * 60 * 60 * 1000;

interface ClosedRecord {
  version: 1;
  savedAt: number;
  salt: string;
  /** A salted hash of each line. */
  lines: string[];
  /** `[line, from, to]` for each stretch the AI wrote. */
  ai: [number, number, number][];
  edits: CapturedEdit[];
}

// ---------------------------------------------------------------------------
// The record and the document
// ---------------------------------------------------------------------------

function hashLines(text: string, salt: string): string[] {
  return text
    .split("\n")
    .map((line) => createHash("sha256").update(salt).update(line).digest("base64url").slice(0, 16));
}

/** Where each line starts. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}

/** What to remember about a document that is closing, or null when there is nothing. */
export function closedRecordOf(doc: Y.Doc, now: number): ClosedRecord | null {
  const { text, spans, edits } = captureAttribution(doc);
  const starts = lineStarts(text);
  const ai: ClosedRecord["ai"] = [];
  const written = spans.filter((s) => s.author === "claude").sort((a, b) => a.from - b.from);
  let line = 0;
  for (const { from, to } of written) {
    while (line + 1 < starts.length && starts[line + 1] <= from) line++;
    for (let i = line; i < starts.length && starts[i] < to; i++) {
      const end = i + 1 < starts.length ? starts[i + 1] - 1 : text.length;
      const [lo, hi] = [Math.max(from, starts[i]), Math.min(to, end)];
      if (lo < hi) ai.push([i, lo - starts[i], hi - starts[i]]);
    }
  }
  if (ai.length === 0 && edits.length === 0) return null;
  const salt = randomBytes(16).toString("base64url");
  return { version: 1, savedAt: now, salt, lines: hashLines(text, salt), ai, edits };
}

/** Which line of the new text each unchanged old line is. */
function unchangedLines(before: string[], after: string[]): Map<number, number> {
  const same = new Map<number, number>();
  const maxEditLength = Math.floor(MAX_DIFF_WORK / (before.length + after.length));
  const changes = diffArrays(before, after, { maxEditLength });
  let [o, n] = [0, 0];
  for (const { added, removed, value } of changes ?? []) {
    if (!added && !removed) value.forEach((_, i) => same.set(o + i, n + i));
    if (!added) o += value.length;
    if (!removed) n += value.length;
  }
  return same;
}

/** Put a record's colours and edits on the document its file was just read into. */
export function applyClosedRecord(doc: Y.Doc, record: ClosedRecord): void {
  const text = extractText(doc);
  const starts = lineStarts(text);
  const same = unchangedLines(record.lines, hashLines(text, record.salt));
  const spans = record.ai.flatMap(([line, from, to], i): AuthorSpan[] => {
    const start = starts[same.get(line) ?? -1];
    if (start === undefined) return [];
    const id = `claude-kept-${i}`;
    const span = { from: start + from, to: start + to };
    return [{ id, author: "claude", timestamp: record.savedAt, ...span }];
  });
  withInternal(doc, () => writeAttribution(doc, spans, record.edits));
}

function isColour(value: unknown): value is [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) return false;
  const [line, from, to] = value;
  return [line, from, to].every((n) => Number.isSafeInteger(n) && n >= 0) && from < to;
}

/** One stored edit, or nothing. A `copy` that says nothing sensible counts as text that went. */
function readCaptured(value: Partial<CapturedEdit> | null): CapturedEdit[] {
  const id: unknown = value?.record?.id;
  const record = typeof id === "string" ? readDirectEdit(id, value?.record) : null;
  if (!record) return [];
  const { index, of } = value?.copy ?? {};
  if (typeof index !== "number" || typeof of !== "number") return [{ record }];
  return index >= 0 && index < of ? [{ record, copy: { index, of } }] : [];
}

/** A stored record, or null when it is not one. Edits past their time are left out. */
export function parseClosedRecord(raw: string, now: number): ClosedRecord | null {
  let value: Partial<ClosedRecord> | null;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (value?.version !== 1 || typeof value.salt !== "string") return null;
  const { savedAt, salt, lines, ai, edits } = value;
  if (typeof savedAt !== "number" || !Array.isArray(lines)) return null;
  if (!Array.isArray(ai) || !ai.every(isColour) || !Array.isArray(edits)) return null;
  if (!lines.every((line) => typeof line === "string")) return null;
  const fresh = now - savedAt <= SESSION_MAX_AGE;
  const waiting = (fresh ? edits : []).slice(0, MAX_DIRECT_EDITS).flatMap(readCaptured);
  return { version: 1, savedAt, salt, lines, ai, edits: waiting };
}

// ---------------------------------------------------------------------------
// The files. Work on one file runs in order, so an open waits for the close
// that is still writing.
// ---------------------------------------------------------------------------

const queues = new Map<string, Promise<void>>();

const inOrder = (name: string, work: () => Promise<void>): Promise<void> =>
  runSerialized(queues, name, work).catch((err: unknown) => {
    console.error("[closed-attribution] %s:", name, err);
  });

/**
 * The record's file name, or null for a path that has none. `docHash` answers
 * an upload's path with the id written in it, which a request can fill with
 * anything, `..\\` included, so only a real hash may become a file name.
 */
export function recordName(filePath: string): string | null {
  const name = `${docHash(filePath)}.json`;
  return RECORD_NAME.test(name) ? name : null;
}

async function readRecord(name: string): Promise<ClosedRecord | null> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(closedDir(), name), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return parseClosedRecord(raw, Date.now());
}

async function storeRecord(name: string, record: ClosedRecord | null): Promise<void> {
  const file = path.join(closedDir(), name);
  if (!record) return fs.rm(file, { force: true });
  await fs.mkdir(closedDir(), { recursive: true, mode: 0o700 });
  await atomicWrite(file, JSON.stringify(record), { maxMode: PRIVATE_FILE_MODE });
}

/**
 * Remember a tab that is closing, or forget what an earlier close remembered.
 * The document is read before this returns; await the result for the write.
 * `keepsSession`: the session stays, and it holds everything already.
 */
export function rememberOnClose(
  { source, filePath }: OpenDoc,
  doc: Y.Doc | undefined,
  keepsSession: boolean,
): Promise<void> {
  const name = recordName(filePath);
  if (source !== "file" || !name || !doc || isStoreReadOnly()) return Promise.resolve();
  let record: ClosedRecord | null = null;
  try {
    if (!keepsSession) record = closedRecordOf(doc, Date.now());
  } catch (err) {
    console.error("[closed-attribution] The colours of a closed file were not kept:", err);
  }
  return inOrder(name, () => storeRecord(name, record));
}

/**
 * After an open read the file: put back the colours and edits its last close
 * remembered, or those of a session that was dropped because the file changed.
 * A session that was restored carries them itself.
 */
export async function restoreAttribution(
  doc: Y.Doc,
  opened: { restored: boolean; staleSession?: SessionData; changedSession?: SessionData },
  filePath: string,
): Promise<void> {
  const name = recordName(filePath);
  if (!name || opened.restored) return;
  const session = opened.staleSession ?? opened.changedSession;
  await inOrder(name, async () => {
    if (session) {
      const scratch = decodeSessionToScratchDoc(session);
      const attribution = captureAttribution(scratch);
      scratch.destroy();
      withInternal(doc, () => applyAttribution(doc, attribution));
      return;
    }
    const record = await readRecord(name);
    if (record) applyClosedRecord(doc, record);
  });
}

/** The user deleted this file's session, or renamed the file. */
export async function forgetClosed(filePath: string): Promise<void> {
  const name = recordName(filePath);
  if (!name || isStoreReadOnly()) return;
  await inOrder(name, () => storeRecord(name, null));
}

async function recordNames(): Promise<string[]> {
  try {
    return (await fs.readdir(closedDir())).filter((name) => RECORD_NAME.test(name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** How many closed files something is kept for. */
export const countClosed = async (): Promise<number> => (await recordNames()).length;

/** The user cleared every session. */
export async function forgetAllClosed(): Promise<void> {
  if (isStoreReadOnly()) return;
  for (const name of await recordNames()) await inOrder(name, () => storeRecord(name, null));
}

/** At start: delete colours after a year, and the text waiting edits hold after 30 days. Never throws. */
export async function sweepClosed(now: number = Date.now()): Promise<void> {
  await sweepRecords(now).catch((err: unknown) => {
    console.error("[closed-attribution] Old records were not cleaned up:", err);
  });
}

async function sweepRecords(now: number): Promise<void> {
  if (isStoreReadOnly()) return;
  await reapOrphanedTemps([closedDir()]);
  for (const name of await recordNames()) {
    await inOrder(name, async () => {
      const { mtimeMs } = await fs.stat(path.join(closedDir(), name));
      if (now - mtimeMs <= SESSION_MAX_AGE) return;
      const record = parseClosedRecord(
        await fs.readFile(path.join(closedDir(), name), "utf-8"),
        now,
      );
      const keep = record && now - record.savedAt <= COLOURS_MAX_AGE && record.ai.length > 0;
      await storeRecord(name, keep ? record : null);
    });
  }
}
