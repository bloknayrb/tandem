import { posix, win32 } from "node:path";

export function pathFlavour(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * Where `p` is below `folder` ("" for the folder itself), or null when it is
 * outside. Both absolute, with their links resolved. By name alone, without
 * case where the system's own disks ignore it: on macOS the answer is in lower
 * case, because `relative` there is not (on Windows it is).
 */
export function pathBelow(
  folder: string,
  p: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const P = pathFlavour(platform);
  const fold = (s: string) => (platform === "darwin" ? s.toLowerCase() : s);
  const down = P.relative(fold(folder), fold(p));
  return down === ".." || down.startsWith(`..${P.sep}`) || P.isAbsolute(down) ? null : down;
}
