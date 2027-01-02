/**
 * Resolving a path's links without letting a planted one reach the network.
 *
 * `realpath` and `stat` follow every link in every component, so on Windows a
 * junction planted at ANY level of a path (not only the leaf) takes them to a
 * share, and the SMB handshake leaks an NTLM hash before a guard could object
 * (#1417). Used by the system-Node walk, by the pictures a document names, and
 * before any path a caller names is opened, saved to or started in.
 *
 * A junction whose target isn't on a lettered drive doesn't show as a link:
 * libuv's `lstat` answers it with a plain `stat`. That is safe because Windows
 * won't follow a junction to a network place (measured on build 26200: ENOENT,
 * and no request reached the host).
 */
import { lstatSync, readlinkSync } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { pathBelow, pathFlavour } from "./path-below.js";

/**
 * Windows extended-length prefix, DRIVE form only (`\\?\C:\…`).
 *
 * Deliberately not `^\\\\\?\\` — `\\?\UNC\server\share\…` must keep its leading
 * `\\` so `isValidNodeBinary`'s UNC rejection still fires. Stripping the prefix
 * blindly would convert an NTLM-leaking UNC path into one that validates, which
 * is the opposite of what this normalization is for.
 */
export const WIN_EXTENDED_DRIVE_RE = /^\\\\\?\\([A-Za-z]:)/;

/** Fixed at load, like the default flavour of `node:path`: the disk has one. */
const HOST = process.platform;

/** Bounds a link chain, as the kernel's own resolver does. */
const MAX_LINK_HOPS = 40;

/** The minimal `lstat` result the walk needs — injectable for tests. */
export interface LinkStat {
  isSymbolicLink(): boolean;
  isFile(): boolean;
}

export interface WalkDeps {
  /** Path flavour. Defaults to this computer's. */
  platform?: NodeJS.Platform;
  /** `lstat` that never follows. Throws when the path cannot be inspected. */
  lstat?: (p: string) => LinkStat;
  /** `readlink`. Throws when the path is not a link or cannot be read. */
  readlink?: (p: string) => string;
}

/** A path's root and the names below it, or null when it has no root or is a UNC or device path. */
function split(q: string, P: typeof posixPath): { root: string; rest: string[] } | null {
  if (rejectUnsafeWindowsPrefix(q) !== null || !P.isAbsolute(q)) return null;
  // `a\\..` is dropped from the text on Windows, wherever `a` leads. Elsewhere it is a step up from there.
  const plain = P === win32Path ? P.normalize(q) : q;
  const { root } = P.parse(plain);
  const rest = plain
    .slice(root.length)
    .split(/[/\\]/)
    .filter((s) => s.length > 0);
  return { root, rest };
}

/** A target Windows' own reader hands back unread: `\??\GLOBALROOT\…`, `\??\Volume{…}\`, etc. */
const NT_NAMESPACE = "\\??\\";
/** `D:docs`: in whatever folder is current on that drive. */
const DRIVE_RELATIVE_RE = /^[a-z]:(?![\\/])/i;
/** A drive with no letter, on this computer. Nothing here can spell a path on it but the link's own. */
const VOLUME_RE = /^\\(?:\\\?|\?\?)\\Volume\{/i;

/** Whether `p` is `folder`, below it, or one of the folders that hold it. */
const isOnTheWay = (p: string, folder: string): boolean =>
  pathBelow(folder, p) !== null || pathBelow(p, folder) !== null;

type Target = { path: string } | "refused" | "volume";

/** Where a link in the folder `dir` points. */
function targetOf(raw: string, dir: string, platform: NodeJS.Platform): Target {
  const P = pathFlavour(platform);
  const windows = platform === "win32";
  if (windows && VOLUME_RE.test(raw)) return "volume";
  if (windows && (raw.startsWith(NT_NAMESPACE) || DRIVE_RELATIVE_RE.test(raw))) return "refused";
  // Elsewhere `//home/me` is `/home/me`.
  const target = windows ? raw.replace(WIN_EXTENDED_DRIVE_RE, "$1") : raw.replace(/^\/+/, "/");
  if (rejectUnsafeWindowsPrefix(target) !== null) return "refused";
  // Root-relative: on the drive of the link itself.
  if (windows && /^[\\/]/.test(target)) return { path: P.join(P.parse(dir).root, target) };
  return { path: P.isAbsolute(target) ? target : P.join(dir, target) };
}

/**
 * `refused`: a link leads away, or can't be shown not to. Otherwise the rest of the path
 * can't be spelled out; `closed` when it may be there, and the user may not look.
 */
type Walked = { real: string } | { refused: boolean; closed?: boolean };
interface Ask {
  call: "lstat" | "readlink";
  at: string;
}
type Answer = { value: unknown } | { err: unknown };

const isMissing = (err: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException)?.code ?? "");
const isClosed = (err: unknown): boolean =>
  ["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException)?.code ?? "");

/**
 * Walks component by component with `lstat`, reads each link with `readlink`,
 * screens its target before using it, and restarts from there. It yields the
 * calls it needs, so one walk serves callers that may block and those that may
 * not. `exact` stops where the rest of the path can't be spelled out; without
 * it the walk goes on by the path the system itself would follow.
 */
function* walk(
  p: string,
  platform: NodeJS.Platform,
  exact: boolean,
): Generator<Ask, Walked, Answer> {
  const P = pathFlavour(platform);
  const start = split(p, P);
  if (!start) return { refused: true };
  let { root: current, rest: pending } = start;
  let hops = 0;
  while (pending.length > 0) {
    const next = P.join(current, pending.shift() as string);
    const seen = yield { call: "lstat", at: next };
    if ("err" in seen && (exact || isMissing(seen.err))) {
      return { refused: false, closed: isClosed(seen.err) };
    }
    if ("err" in seen || !(seen.value as LinkStat).isSymbolicLink()) {
      current = next;
      continue;
    }
    // Past the limit, the system may still follow what this no longer does.
    if (++hops > MAX_LINK_HOPS) return { refused: true };
    const link = yield { call: "readlink", at: next };
    if ("err" in link) return { refused: true };
    const target = targetOf(link.value as string, current, platform);
    if (target === "refused") return { refused: true };
    if (target === "volume") {
      if (exact) return { refused: false };
      current = next;
      continue;
    }
    const restarted = split(target.path, P);
    if (!restarted) return { refused: true };
    current = restarted.root;
    pending = [...restarted.rest, ...pending];
  }
  return { real: current };
}

function walkSync(p: string, deps: WalkDeps, exact: boolean): Walked {
  const calls = {
    lstat: deps.lstat ?? ((q: string) => lstatSync(q)),
    readlink: deps.readlink ?? ((q: string) => readlinkSync(q)),
  };
  const answer = ({ call, at }: Ask): Answer => {
    try {
      return { value: calls[call](at) };
    } catch (err) {
      return { err };
    }
  };
  const steps = walk(p, deps.platform ?? HOST, exact);
  let step = steps.next();
  while (!step.done) step = steps.next(answer(step.value));
  return step.value;
}

/**
 * Resolve `p` to its real path WITHOUT following any link before its target
 * has been screened. Null on any refusal, any unreadable component, or more
 * than {@link MAX_LINK_HOPS} links.
 */
export function screenedRealPath(p: string, deps: WalkDeps = {}): string | null {
  const walked = walkSync(p, deps, true);
  return "real" in walked ? walked.real : null;
}

/** What to tell the user of a path {@link linkLeadsAway} refuses. */
export const LINK_LEADS_AWAY =
  "This path goes through a link that leads to a network location, or that can't be checked.";

const refuses = (walked: Walked): boolean => "refused" in walked && walked.refused;

/**
 * Whether a link in the absolute path `p` leads off this computer, or can't be
 * shown not to. For a caller that goes on to `realpath`, `stat` or open `p`,
 * and keeps the string that gives it: ask before the first such call. False for
 * a path that isn't there.
 */
export const linkLeadsAway = (p: string, deps: WalkDeps = {}): boolean =>
  refuses(walkSync(p, deps, false));

/**
 * `within` stops it before a call on anything outside that folder: even `lstat`
 * on a place that is mounted when it is asked for reaches the network.
 */
async function walkAsync(p: string, exact: boolean, within?: string): Promise<Walked> {
  const calls = { lstat: (q: string) => lstat(q), readlink: (q: string) => readlink(q) };
  const answer = ({ call, at }: Ask): Promise<Answer> =>
    calls[call](at).then(
      (value: unknown) => ({ value }),
      (err: unknown) => ({ err }),
    );
  const steps = walk(p, HOST, exact);
  let step = steps.next();
  while (!step.done) {
    if (within !== undefined && !isOnTheWay(step.value.at, within)) return { refused: true };
    step = steps.next(await answer(step.value));
  }
  return step.value;
}

/** {@link screenedRealPath} for a caller that must not block on a drive that has gone. */
export async function screenedRealPathAsync(p: string): Promise<string | null> {
  const walked = await walkAsync(p, true);
  return "real" in walked ? walked.real : null;
}

/**
 * {@link screenedRealPathAsync} that asks about nothing outside `folder`, whose
 * own links are resolved. `"outside"` when a link leads out of it, `"unreadable"` when
 * the user may not look there, and null when nothing is there.
 */
export async function screenedRealPathBelow(
  p: string,
  folder: string,
): Promise<{ real: string } | "outside" | "unreadable" | null> {
  const walked = await walkAsync(p, true, folder);
  if ("refused" in walked) return walked.refused ? "outside" : walked.closed ? "unreadable" : null;
  return pathBelow(folder, walked.real) ? walked : "outside";
}

/** {@link linkLeadsAway} for a caller that must not block on a drive that has gone. */
export async function linkLeadsAwayAsync(p: string): Promise<boolean> {
  return refuses(await walkAsync(p, false));
}

const invalidPath = (reason: string): Error =>
  Object.assign(new Error(reason), { code: "INVALID_PATH" });

/** Throw INVALID_PATH if `p` carries a UNC / extended-length / device prefix. */
export function assertSafePathPrefix(p: string): void {
  const reason = rejectUnsafeWindowsPrefix(p);
  if (reason) throw invalidPath(reason);
}

/** Throw INVALID_PATH if {@link linkLeadsAway}. */
export function assertNoLinkLeadsAway(p: string): void {
  if (linkLeadsAway(p)) throw invalidPath(LINK_LEADS_AWAY);
}

/** Why the absolute path `p` may not be handed to `realpath`, by its prefix or a link in it; null if it may. */
export async function unsafePathReason(p: string): Promise<string | null> {
  return rejectUnsafeWindowsPrefix(p) ?? ((await linkLeadsAwayAsync(p)) ? LINK_LEADS_AWAY : null);
}
