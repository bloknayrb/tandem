/**
 * Which files Tandem opened only seconds ago (#2900), in one small file beside
 * the sessions. Startup reads it to tell a file that may be what stopped Tandem
 * from one that is known to be fine, so that a file that stops Tandem as it
 * opens can't do so at every start:
 *
 *  - a file just opened, or whose content was just replaced, is `opened` until it has been open for `SETTLE_MS`;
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
/** The same for one startup reopened: the window still has to connect and load it. */
export const REOPENED_SETTLE_MS = 15_000;

export const justOpenedFile = () => path.join(resolveAppDataDir(), "just-opened.json");

interface Entry {
  stage: Stage;
  /**
   * What a clean exit does: forget one opened in this `run`, try one `startup`
   * reopened again, and keep one it left `closed` until its session is gone.
   */
  from: "run" | "startup" | "closed";
  /** It is open, so its time counts, once a window can load it. */
  open?: boolean;
  timer?: NodeJS.Timeout;
}

const entries = new Map<string, Entry>();
/** Off until startup has reopened the last run's files: those are not something the user just opened. */
let recording = false;
/** Off until the servers listen: before that no window can load a file, and so none has proved itself. */
let counting = false;
let exiting = false;
/** `entries` holds what the last run left. A run that ends before that (another Tandem is running) leaves the list alone. */
let taken = false;
/** The file startup is reopening now, or reopened last. */
let trying: string | null = null;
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
    // Once: a full disk would repeat it every two seconds.
    if (!unwritten) {
      console.error("[Tandem] Could not record which files were just opened:", err);
    }
    return false;
  }
}

function forget(filePath: string): void {
  clearTimeout(entries.get(filePath)?.timer);
  if (entries.delete(filePath)) write();
}

function add(filePath: string, stage: Stage, from: Entry["from"]): void {
  clearTimeout(entries.get(filePath)?.timer);
  entries.set(filePath, { stage, from });
}

/** `filePath` is open: it is known fine once it has stayed open. */
export function settle(filePath: string): void {
  const entry = entries.get(filePath);
  if (!entry) return;
  entry.open = true;
  clearTimeout(entry.timer);
  if (!counting) return;
  const stay = entry.from === "startup" ? REOPENED_SETTLE_MS : SETTLE_MS;
  entry.timer = setTimeout(() => forget(filePath), stay).unref();
}

/**
 * The user, or an AI, is opening `filePath`. Call `settle` once it is open. One
 * startup reopened keeps its last chance, closed and opened again or not.
 */
export function noteOpened(filePath: string): void {
  if (!recording || isUploadPath(filePath)) return;
  const known = entries.get(filePath);
  if (known?.from === "startup") {
    clearTimeout(known.timer);
    return;
  }
  add(filePath, "opened", "run");
  write();
}

/**
 * An open file's content is about to be replaced (a reload, a restore): the new
 * content has not proved itself. Call it before the content is parsed, which may
 * be what stops Tandem, and `settle` once that is over.
 */
export function noteReplacing(filePath: string): void {
  if (!entries.has(filePath)) noteOpened(filePath);
  clearTimeout(entries.get(filePath)?.timer);
}

/**
 * May `filePath` get a session, which makes the next start reopen it? Not while
 * the list can't be written, or one that stops Tandem would do so at every start.
 */
export function mayBeReopened(filePath: string): boolean {
  return !unwritten || !entries.has(filePath);
}

/** Write again what the last write could not, so the file does not go on naming one that is fine. */
export function retryUnwritten(): void {
  if (unwritten) write();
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
  taken = true;
  for (const { timer } of entries.values()) clearTimeout(timer);
  entries.clear();
  for (const filePath of filePaths) add(filePath, "reopening", "startup");
  for (const filePath of closed) add(filePath, "reopening", "closed");
  if (write()) return true;
  for (const filePath of filePaths) add(filePath, "opened", "startup");
  return false;
}

/** Startup reopens `filePath` next. */
export function noteTrying(filePath: string): void {
  trying = filePath;
}

/** `filePath` was refused and Tandem is still running, so the attempt doesn't count. */
export function noteRefused(filePath: string): void {
  if (!entries.has(filePath)) return;
  add(filePath, "opened", "startup");
  write();
}

/**
 * Startup has reopened what it will: every open from here on is recorded. Where
 * the restore failed before it read the list, that is still the last run's, and
 * is kept as it is.
 */
export function startRecording(): void {
  if (!taken) for (const [filePath, stage] of readJustOpened()) add(filePath, stage, "closed");
  recording = true;
  taken = true;
}

/** The servers listen, so a window can load what is open: its time starts now. */
export function startCounting(): void {
  counting = true;
  for (const [filePath, { open }] of entries) if (open) settle(filePath);
}

/** Tandem is ending because of an error: whatever is listed may have caused it, so it stays. */
export function noteFatalError(): void {
  exiting = true;
}

/**
 * Any other exit, a clean quit, a port that is taken or a build's unwired
 * ownership seam, is no file's fault. A crash never gets here. Except the one
 * startup was still reopening: that may be what hung, until somebody stopped
 * Tandem. Those after it were never tried. A clean quit calls this before it
 * lets go of the store: after that, the list belongs to whichever Tandem takes
 * it next.
 */
export function noteCleanExit(): void {
  if (exiting || !taken) return;
  for (const [filePath, { from, open }] of [...entries]) {
    if (from === "run") entries.delete(filePath);
    if (from === "startup" && (open || recording || filePath !== trying)) {
      add(filePath, "opened", from);
    }
  }
  write();
  exiting = true;
}
process.on("exit", noteCleanExit);

/** Tests: end this run, as a crash (the list stays) or as any other exit. */
export function endRunForTests(how: "crash" | "exit"): void {
  if (how === "exit") noteCleanExit();
  for (const { timer } of entries.values()) clearTimeout(timer);
  entries.clear();
  recording = false;
  counting = false;
  taken = false;
  trying = null;
  exiting = false;
  unwritten = false;
}
