import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Resolve a file relative to the repo/package root. Checks direct __dirname-relative
 * paths first so the function works reliably in the packaged Tauri sidecar layout,
 * where package.json does NOT exist alongside the bundle (breaking the walk-based anchor).
 *
 * Layout reference:
 *   dev:        src/server/mcp/  →  ../../<file>  (repo root)
 *   bundled:    dist/server/     →  ../../<file>  (repo root)
 *   Tauri pkg:  resource_dir/dist/server/  →  ../../<file>  (resource_dir root)
 *               Files must be present in resource_dir via tauri.conf.json resources.
 *
 * Falls back to a package.json-anchored walk for unusual layouts.
 */
export function findRepoFile(startDir: string, relPath: string): string | undefined {
  for (const prefix of ["../..", ".."]) {
    const candidate = join(startDir, prefix, relPath);
    if (existsSync(candidate)) return candidate;
  }
  let dir = startDir;
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, relPath);
    if (existsSync(candidate) && existsSync(join(dir, "package.json"))) {
      return candidate;
    }
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** @deprecated Use findRepoFile(startDir, "CHANGELOG.md") instead. Kept for test compatibility. */
export function findChangelogPath(startDir: string): string | undefined {
  return findRepoFile(startDir, "CHANGELOG.md");
}

/**
 * The licence text this copy ships with. The desktop bundle carries it as
 * `LICENSE.txt` (tauri.conf.json `bundle.resources`), because `/api/open`
 * refuses an extensionless file; a dev checkout and the npm package carry the
 * repository's bare `LICENSE`.
 */
export function findLicensePath(startDir: string): string | undefined {
  const bundled = join(startDir, "../..", "LICENSE.txt");
  if (existsSync(bundled)) return bundled;
  return findRepoFile(startDir, "LICENSE");
}
