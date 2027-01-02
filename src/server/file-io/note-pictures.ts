/**
 * The pictures a Markdown document names, from the user's own folder, for the
 * editor to show.
 *
 * The document may be a stranger's or a model's, and it is enough to open it:
 * nobody clicks. So an address is judged as text before anything is asked of
 * the disk; links are walked by `screenedRealPathBelow`, which asks about
 * nothing outside the folder; and a file is shown only when it lies visibly
 * below it, on the same disk, and its own bytes say that it is a picture. The
 * answer goes to Tandem's own window alone (`routes/note-pictures.ts`).
 *
 * One job at a time, each with a time limit: the folder can be on a network
 * drive that has gone. Nothing here is logged: the names are the user's.
 */
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  judgePicture,
  MAX_PICTURE_BYTES,
  type PictureAnswer,
  type PictureTarget,
  type RefusedPicture,
} from "../../shared/note-pictures.js";
import type { PmdImageType } from "../../shared/pmd/view-data.js";
import { PICTURE_NAME } from "../../shared/wikilink.js";
import { settlesWithin } from "../settles-within.js";
import { PICTURES, takeDiskSlot } from "./disk-slots.js";
import {
  fold,
  isHiddenName,
  NameMatch,
  namesOf,
  readAddress,
  readPlace,
  readTarget,
  type Steps,
} from "./note-names.js";
import {
  foldersFor,
  type NotesFolders,
  statOf,
  type WalkState,
  walkFolder,
} from "./notes-folder.js";
import { withPlainFile } from "./plain-file.js";
import { readUpTo } from "./regular-file.js";
import { deviceOf } from "./same-file.js";
import { screenedRealPathAsync, screenedRealPathBelow } from "./screened-real-path.js";
import { looksLikeShortName } from "./short-names.js";

/** Where a size still hasn't come by here, it is no picture a camera or a program made. */
const MAX_HEAD_BYTES = 4 * 1024 * 1024;
const FIRST_READ = 64 * 1024;

const WALK_LIMITS = { entries: 100_000, depth: 32 };
const SIZES_TIME_MS = 10_000;
/** How much of that the folder may be gone through in, and how much may have passed before. */
const LISTING_PART = 0.5;
const BEFORE_PART = 0.3;
/** One that took this much of it is kept for so many times as long as it took. */
const SLOW_PART = 0.05;
const KEPT_TIMES = 5;
/** A file kept in the cloud is downloaded by reading it. */
const BYTES_TIME_MS = 60_000;
/** Longer than two whole pictures take: a window asks for that many at once. */
const TURN_TIME_MS = 130_000;
const MAX_WAITING = 32;

interface Request {
  /** The document's own path. */
  filePath: string;
  signal?: AbortSignal;
  /** For its turn, and then for the job. */
  timeMs?: number;
  home?: string;
}

/** What each target is, in order. */
export async function findPictures(
  request: Request & {
    targets: readonly PictureTarget[];
    /** The user is back from elsewhere: a file may have come since the last look. */
    fresh?: boolean;
  },
): Promise<PictureAnswer[]> {
  const { targets, fresh, timeMs = SIZES_TIME_MS } = request;
  // Filled as the job goes, so one that is given up has answered for those it got to.
  const answers: PictureAnswer[] = targets.map(() => ({ reason: "later" }));
  await inTurn(request, SIZES_TIME_MS, async (signal) => {
    const start = performance.now();
    if (fresh) slow = null;
    const place = await placeOf(request);
    // It can be a network drive that is away for a moment.
    if (!place) return;
    const named: [number, Steps][] = [];
    for (const [i, target] of targets.entries()) {
      if (signal.aborted) return;
      const first = await follow(place, target, signal);
      if (signal.aborted) return;
      if ("names" in first) named.push([i, first]);
      else answers[i] = first;
    }
    // With little time left they are asked for again, and then without the others.
    const isLate = performance.now() - start > timeMs * BEFORE_PART;
    if (named.length > 0) await lookUpAll(place, named, answers, isLate ? 0 : timeMs, signal);
  });
  return [...answers];
}

export type PictureBytes = { type: PmdImageType; bytes: Buffer };

/** The bytes of one that {@link findPictures} found, by its `at`, while it is still version `v`. */
export async function readPicture(
  request: Request & { at: string; v: string },
): Promise<PictureBytes | RefusedPicture> {
  const { at, v } = request;
  const read = await inTurn(request, BYTES_TIME_MS, async (signal) => {
    const place = knownPlace(request) ?? (await placeOf(request));
    // It was there a moment ago, and can be again: a drive that was taken out.
    if (!place) return { reason: "later" } as const;
    const names = readPlace(at);
    if (!names) return { reason: "missing" } as const;
    return withPicture(place, path.join(place.paths, ...names), async (handle, stat) => {
      if (versionOf(stat) !== v) return { reason: "changed" };
      const bytes = await readUpTo(handle, Number(stat.size), signal);
      const picture = judgePicture(bytes);
      return "reason" in picture ? picture : { type: picture.type, bytes };
    });
  });
  return read ?? { reason: "later" };
}

let last: Promise<void> = Promise.resolve();
let waiting = 0;

/**
 * Runs `job` when those before it are done. Null when it did not finish in
 * time; those behind it then wait until it has, because what hangs is a thread.
 */
async function inTurn<T>(
  { signal: asked, timeMs }: Request,
  usualMs: number,
  job: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  if (waiting >= MAX_WAITING) return null;
  const before = last;
  let done = () => {};
  last = new Promise((resolve) => {
    done = resolve;
  });
  waiting++;
  const gone = new Promise((resolve) => asked?.addEventListener("abort", resolve, { once: true }));
  const isTurn = await settlesWithin(Promise.race([before, gone]), timeMs ?? TURN_TIME_MS);
  waiting--;
  if (!isTurn || asked?.aborted) {
    void before.then(done);
    return null;
  }
  const release = takeDiskSlot(PICTURES);
  if (!release) {
    done();
    return null;
  }
  const stop = new AbortController();
  const signal = asked ? AbortSignal.any([asked, stop.signal]) : stop.signal;
  const work = job(signal).finally(() => {
    release();
    done();
  });
  if (await settlesWithin(work, timeMs ?? usualMs)) return work;
  stop.abort();
  return null;
}

interface Place extends NotesFolders {
  /** The document's own folder, its links resolved. */
  dir: string;
  /** The disk the folder is on. */
  device: bigint;
}

/** The last place found, kept a moment: a note's pictures are read one by one. */
let known: { dir: string; home: string; place: Place; until: number } | null = null;
const KNOWN_MS = 10_000;

function knownPlace({ filePath, home = homedir() }: Request): Place | null {
  const isSame = known?.dir === path.dirname(filePath) && known.home === home;
  return known && isSame && performance.now() < known.until ? known.place : null;
}

async function placeOf({ filePath, home = homedir() }: Request): Promise<Place | null> {
  const written = path.dirname(filePath);
  const dir = await screenedRealPathAsync(written);
  const folders = dir && (await foldersFor(dir, home));
  const top = folders && (await statOf(folders.paths));
  if (!dir || !top) return null;
  const place = { ...folders, dir, device: deviceOf(top) };
  known = { dir: written, home, place, until: performance.now() + KNOWN_MS };
  return place;
}

/** What a target is, or the name to look for where its text does not say where the file is. */
async function follow(
  place: Place,
  { form, text }: PictureTarget,
  signal: AbortSignal,
): Promise<PictureAnswer | Steps> {
  if (form === "name") return readTarget(text);
  const steps = readAddress(text);
  if ("reason" in steps) return steps;
  const places = placesOf(place, steps);
  if (!places) return { reason: "outside" };
  for (const at of places) {
    const answer = await describe(place, at, signal);
    if (!("reason" in answer) || answer.reason !== "missing") return answer;
  }
  // With its links written as Markdown, Obsidian still writes a name alone.
  const isName = place.obsidian && steps.start === "" && steps.names.length === 1;
  return isName ? { ...steps, names: steps.names.map(fold) } : { reason: "missing" };
}

/** Where a written path can lead: from the document's folder, or else from the top one. Null when out of that. */
function placesOf(place: Place, { start, up, names }: Steps): string[] | null {
  if (up > namesOf(path.relative(place.paths, place.dir)).length) return null;
  const own = path.join(place.dir, ...Array<string>(up).fill(".."), ...names);
  const top = path.join(place.paths, ...names);
  if (start === "/") return [top];
  return start === "." || own === top ? [own] : [own, top];
}

/** The pictures of the notes folder, by their own names, folded. */
interface Listing extends WalkState {
  files: Map<string, string[]>;
}

/** The last one that took long, so that a large folder on a slow disk is not gone through all the time. */
let slow: { of: string; listing: Listing; until: number } | null = null;

/** What a listing depends on: the document's own folder, too, as it can be a hidden one. */
const listingOf = ({ names, topOnly, dir }: Place) => JSON.stringify([names, topOnly, dir]);

const keptListing = (place: Place): Listing | null =>
  slow?.of === listingOf(place) && performance.now() < slow.until ? slow.listing : null;

async function list(place: Place, timeMs: number, signal: AbortSignal): Promise<Listing> {
  const listing: Listing = { files: new Map(), cut: false, unread: false };
  const folder = { root: place.names, topOnly: place.topOnly, own: place.dir };
  const start = performance.now();
  const late = AbortSignal.timeout(timeMs * LISTING_PART);
  await walkFolder(folder, WALK_LIMITS, AbortSignal.any([signal, late]), listing, (at) => {
    if (!PICTURE_NAME.test(at) || isHidden(place, namesFrom(place, at))) return;
    const name = fold(path.basename(at));
    const same = listing.files.get(name);
    if (same) same.push(at);
    else listing.files.set(name, [at]);
  });
  // What it got to is an answer, and the rest would take as long the next time.
  if (late.aborted) listing.cut = true;
  const now = performance.now();
  const took = now - start;
  // Not one that was given up: a single call hung, and says nothing of the folder.
  if (!signal.aborted && took > timeMs * SLOW_PART) {
    slow = { of: listingOf(place), listing, until: now + took * KEPT_TIMES };
  }
  return listing;
}

const namesFrom = ({ paths }: Place, at: string) =>
  path.relative(paths, at).split(path.sep).filter(Boolean);

/** Whether a file is in a hidden folder, or hidden. The document's own can be: the user opened it there. */
function isHidden(place: Place, names: string[]): boolean {
  const own = namesFrom(place, place.dir);
  const isBeside = own.every((name, i) => name === names[i]);
  return names.slice(isBeside ? own.length : 0).some(isHiddenName);
}

/** Fills in `answers` for the names. None are when there is no time to go through the folder. */
async function lookUpAll(
  place: Place,
  named: readonly [number, Steps][],
  answers: PictureAnswer[],
  timeMs: number,
  signal: AbortSignal,
): Promise<void> {
  const listing = keptListing(place) ?? (timeMs > 0 ? await list(place, timeMs, signal) : null);
  if (!listing) return;
  for (const [i, wanted] of named) {
    if (signal.aborted) return;
    const answer = await lookUp(place, listing.files, wanted, signal);
    if (signal.aborted) return;
    const isCut = listing.cut && "reason" in answer && answer.reason === "missing";
    answers[i] = isCut ? { reason: "cut" } : answer;
  }
}

/** The likeliest file called that. */
async function lookUp(
  place: Place,
  files: Map<string, string[]>,
  wanted: Steps,
  signal: AbortSignal,
): Promise<PictureAnswer> {
  const below = (at: string) => namesOf(path.relative(place.names, at));
  const match = new NameMatch(wanted, below(place.dir));
  if (match.outside) return { reason: "outside" };
  const found = (files.get(wanted.names.at(-1) as string) ?? [])
    .map((at) => ({ filePath: at, names: below(at) }))
    .filter((f) => match.fits(f.names.slice(0, -1)));
  const best = match.inOrder(found)[0];
  return best ? describe(place, best.filePath, signal) : { reason: "missing" };
}

/** A picture's size and kind, from the first part of its file. */
function describe(place: Place, at: string, signal: AbortSignal): Promise<PictureAnswer> {
  return withPicture<PictureAnswer>(place, at, async (handle, stat, shown) => {
    const size = Number(stat.size);
    for (let length = FIRST_READ; ; length *= 4) {
      const picture = judgePicture(await readUpTo(handle, Math.min(length, size), signal), true);
      if (!("reason" in picture)) return { at: shown, v: versionOf(stat), ...picture };
      const isLast = length >= size || length >= MAX_HEAD_BYTES;
      if (picture.reason !== "unreadable" || isLast) return picture;
    }
  });
}

/**
 * Opens the file at `at` if it is one that may be shown: visibly below the
 * folder, by its real path, and on the folder's own disk.
 */
async function withPicture<T>(
  place: Place,
  at: string,
  use: (handle: FileHandle, stat: BigIntStats, shown: string) => Promise<T | RefusedPicture>,
): Promise<T | RefusedPicture> {
  const { paths: root, pathsTopOnly, device } = place;
  const walked = await screenedRealPathBelow(at, root);
  if (!walked) return { reason: "missing" };
  if (typeof walked === "string") return { reason: walked };
  const names = namesFrom(place, walked.real);
  if (pathsTopOnly && names.length > 1) return { reason: "outside" };
  if (isHidden(place, names)) return { reason: "hidden" };
  if (await hasShortName(root, names)) return { reason: "outside" };
  const seen = await statOf(walked.real);
  if (!seen?.isFile()) return { reason: "missing" };
  // Another disk, mounted in the folder, can be a network one.
  if (deviceOf(seen) !== device) return { reason: "outside" };
  return withPlainFile(walked.real, root, async (handle, stat) => {
    if (stat.size > BigInt(MAX_PICTURE_BYTES)) return { reason: "too-large" };
    return use(handle, stat, `/${names.join("/")}`);
  });
}

/** Whether a name is one that Windows made up (`GIT~1`), which could stand for a hidden folder's. */
async function hasShortName(root: string, names: string[]): Promise<boolean> {
  for (const [i, name] of names.entries()) {
    if (!looksLikeShortName(name)) continue;
    // A folder lists the names its files were given, and never those.
    const listed = await readdir(path.join(root, ...names.slice(0, i))).catch(() => []);
    if (!listed.some((n) => fold(n) === fold(name))) return true;
  }
  return false;
}

const versionOf = (s: BigIntStats) => `${s.size.toString(36)}-${s.mtimeNs.toString(36)}`;
