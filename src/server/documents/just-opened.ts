/**
 * Which files Tandem opened only seconds ago (#2900), in one small file beside
 * the sessions. Startup reads it to tell a file that may be what stopped Tandem
 * from one that is known to be fine, so that a file that stops Tandem as it
 * opens can't do so at every start:
 *
 *  - a file the user opened is `opened` until it has been open for `SETTLE_MS`;
 *  - startup reopens such a file, listed as `reopening` until it has stayed open;
 *  - one the last start listed as `reopening` stays closed (`not-reopened.ts`).
 *
 * Kept out of the sessions on purpose: many writers rewrite those, and each
 * would have to carry the state along. Written synchronously, because the next
 * thing that happens may be the crash.
 */

import fs from "node:fs";
import path from "node:path";
import { isUploadPath } from "../../shared/paths.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { publishFileSync } from "../file-io/publish-file.js";
import { resolveAppDataDir } from "../platform.js";

type Stage = "opened" | "reopening";

/** How long a file must stay open to be known fine. One that stops Tandem does so at once. */
export const SETTLE_MS = 5_000;

export const justOpenedFile = () => path.join(resolveAppDataDir(), "just-opened.json");

interface Entry {
  stage: Stage;
  /**
   * What a clean exit does: forget one opened in this `run`, try one `startup`
   * reopened again, and keep one it left `closed` until its session is gone.
   */
  by: "run" | "startup" | "closed";
  timer?: NodeJS.Timeout;
}

const entries = new Map<string, Entry>();
/** Off until startup is over: what it reopens is not something the user just opened. */
let counting = false;
let exiting = false;
/** The last write failed, so the file does not say what `entries` does. */
let unwritten = false;

function write(): boolean {
  unwritten = !tryWrite();
  return !unwritten;
}

/** Replace the list. False when it could not be written. */
function tryWrite(): boolean {
  // A second Tandem must not write the files of the one that holds the store.
  if (exiting || isStoreReadOnly()) return true;
  try {
    const file = justOpenedFile();
    if (entries.size === 0) {
      fs.rmSync(file, { force: true });
      return true;
    }
    const list = Object.fromEntries([...entries].map(([filePath, { stage }]) => [filePath, stage]));
    const tmp = `${file}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(tmp, { force: true }); // a crash may have left one, and it is created new
    publishFileSync(tmp, file, JSON.stringify(list));
    return true;
  } catch (err) {
    console.error("[Tandem] Could not record which files were just opened:", err);
    return false;
  }
}

function forget(filePath: string): void {
  clearTimeout(entries.get(filePath)?.timer);
  if (entries.delete(filePath)) write();
}

function add(filePath: string, stage: Stage, by: Entry["by"]): void {
  clearTimeout(entries.get(filePath)?.timer);
  entries.set(filePath, { stage, by });
}

/** `filePath` is open: it is known fine once it has stayed open. */
export function settle(filePath: string): void {
  const entry = entries.get(filePath);
  clearTimeout(entry?.timer);
  if (entry) entry.timer = setTimeout(() => forget(filePath), SETTLE_MS).unref();
}

/** The user, or an AI, is opening `filePath`. Call `settle` once it is open. */
export function noteOpened(filePath: string): void {
  if (!counting || isUploadPath(filePath)) return;
  add(filePath, "opened", "run");
  write();
}

/**
 * May `filePath` get a session, which makes the next start reopen it? Not while
 * the list can't be written, or one that stops Tandem would do so at every start.
 */
export function mayBeReopened(filePath: string): boolean {
  return !unwritten || !entries.has(filePath) || write();
}

/** What the last run left. Nothing for a second Tandem: the list is about the first one. */
export function readJustOpened(): Map<string, Stage> {
  if (isStoreReadOnly()) return new Map();
  try {
    const list = Object.entries(JSON.parse(fs.readFileSync(justOpenedFile(), "utf-8")));
    return new Map(
      list.filter((e): e is [string, Stage] => e[1] === "opened" || e[1] === "reopening"),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[Tandem] Could not read which files were just opened:", err);
    }
    return new Map();
  }
}

/**
 * Startup is about to reopen `filePaths`, and leaves `closed` closed. False when
 * that can't be recorded: then none may be opened, and each keeps its one try.
 */
export function noteReopening(filePaths: string[], closed: string[]): boolean {
  for (const { timer } of entries.values()) clearTimeout(timer);
  entries.clear();
  for (const filePath of filePaths) add(filePath, "reopening", "startup");
  for (const filePath of closed) add(filePath, "reopening", "closed");
  process.off("exit", onExit).on("exit", onExit);
  if (write()) return true;
  for (const filePath of filePaths) add(filePath, "opened", "startup");
  return false;
}

/** `filePath` was refused and Tandem is still running, so the attempt doesn't count. */
export function noteRefused(filePath: string): void {
  if (!entries.has(filePath)) return;
  add(filePath, "opened", "startup");
  write();
}

/** Startup is over. */
export function startCounting(): void {
  counting = true;
}

/** Tandem is ending because of an error: whatever is listed may have caused it, so it stays. */
export function noteFatalError(): void {
  exiting = true;
}

/**
 * Any other exit, a clean quit or a port that is taken, is no file's fault. A
 * crash never gets here.
 */
function onExit(): void {
  for (const [filePath, { by }] of [...entries]) {
    if (by === "run") entries.delete(filePath);
    if (by === "startup") add(filePath, "opened", by);
  }
  write();
}

/** Tests: end this run, as a crash (the list stays) or as any other exit. */
export function endRunForTests(how: "crash" | "exit"): void {
  if (how === "exit") onExit();
  for (const { timer } of entries.values()) clearTimeout(timer);
  entries.clear();
  counting = false;
  exiting = false;
}
