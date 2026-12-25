import path from "path";

/**
 * Compare two filesystem paths for identity. Case-insensitive on Windows, to
 * match `docIdFromPath`'s lowercasing and the OS's case-insensitive semantics.
 */
export function pathsEqual(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}
