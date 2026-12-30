/**
 * Resolving a path's links without letting a planted one reach the network.
 *
 * `realpath` and `stat` follow every link in every component, so on Windows a
 * junction planted at ANY level of a path (not only the leaf) takes them to a
 * share, and the SMB handshake leaks an NTLM hash before a guard could object
 * (#1417). Used by the system-Node walk and by the pictures a document names.
 */
import { lstatSync, readlinkSync } from "node:fs";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";

/**
 * Windows extended-length prefix, DRIVE form only (`\\?\C:\…`).
 *
 * Deliberately not `^\\\\\?\\` — `\\?\UNC\server\share\…` must keep its leading
 * `\\` so `isValidNodeBinary`'s UNC rejection still fires. Stripping the prefix
 * blindly would convert an NTLM-leaking UNC path into one that validates, which
 * is the opposite of what this normalization is for.
 */
export const WIN_EXTENDED_DRIVE_RE = /^\\\\\?\\([A-Za-z]:)/;

/** Bounds a link chain, as the kernel's own resolver does. */
const MAX_LINK_HOPS = 40;

/** The minimal `lstat` result the walk needs — injectable for tests. */
export interface LinkStat {
  isSymbolicLink(): boolean;
  isFile(): boolean;
}

export interface WalkDeps {
  /** Path flavour. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** `lstat` that never follows. Throws when the path cannot be inspected. */
  lstat?: (p: string) => LinkStat;
  /** `readlink`. Throws when the path is not a link or cannot be read. */
  readlink?: (p: string) => string;
}

export function pathFlavour(platform: NodeJS.Platform): typeof posixPath {
  return platform === "win32" ? win32Path : posixPath;
}

/** A path's root and the names below it, or null when it has no root or is a UNC or device path. */
function split(q: string, P: typeof posixPath): { root: string; rest: string[] } | null {
  if (rejectUnsafeWindowsPrefix(q) !== null || !P.isAbsolute(q)) return null;
  const { root } = P.parse(q);
  const rest = q
    .slice(root.length)
    .split(/[/\\]/)
    .filter((s) => s.length > 0);
  return { root, rest };
}

/** Where a link in the folder `dir` points, as an absolute path; null for a UNC or device target. */
function targetOf(raw: string, dir: string, platform: NodeJS.Platform): string | null {
  const P = pathFlavour(platform);
  const target = raw.replace(WIN_EXTENDED_DRIVE_RE, "$1");
  if (rejectUnsafeWindowsPrefix(target) !== null) return null;
  // Root-relative: on the drive of the link itself.
  if (platform === "win32" && /^[\\/]/.test(target)) return P.join(P.parse(dir).root, target);
  return P.isAbsolute(target) ? target : P.join(dir, target);
}

/**
 * Resolve `p` to its real path WITHOUT following any link before its target
 * has been screened.
 *
 * Walks component by component with `lstat`, reads each link with `readlink`,
 * screens the target with `rejectUnsafeWindowsPrefix` before using it, and
 * restarts the walk from the target. Returns null on any refusal, any
 * unreadable component, or more than {@link MAX_LINK_HOPS} links.
 */
export function screenedRealPath(p: string, deps: WalkDeps = {}): string | null {
  const platform = deps.platform ?? process.platform;
  const P = pathFlavour(platform);
  const lstat = deps.lstat ?? ((q: string) => lstatSync(q));
  const readlink = deps.readlink ?? ((q: string) => readlinkSync(q));

  const start = split(p, P);
  if (!start) return null;
  let { root: current, rest: pending } = start;
  let hops = 0;
  while (pending.length > 0) {
    const segment = pending.shift() as string;
    if (segment === ".") continue;
    if (segment === "..") {
      current = P.dirname(current);
      continue;
    }
    const next = P.join(current, segment);
    let link: string;
    try {
      if (!lstat(next).isSymbolicLink()) {
        current = next;
        continue;
      }
      link = readlink(next);
    } catch {
      return null;
    }
    const target = ++hops > MAX_LINK_HOPS ? null : targetOf(link, current, platform);
    const restarted = target === null ? null : split(target, P);
    if (!restarted) return null;
    current = restarted.root;
    pending = [...restarted.rest, ...pending];
  }
  return current;
}
