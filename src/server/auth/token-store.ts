import crypto from "crypto";
import fs from "fs";
import path from "path";
import { getTokenFilePath, readTokenFromFile } from "../../shared/auth/token-file.js";
import { flushHandle } from "../file-io/flush-unsupported.js";

export { getTokenFilePath, readTokenFromFile } from "../../shared/auth/token-file.js";

/**
 * Read the token file, looking again for up to 250 ms while it can't be read:
 * a virus scanner or a rotation can hold it for a moment on Windows. Throws
 * when it still can't be, so a token that may be there is never replaced.
 * With `waitForToken`, an empty file is looked at again too: the process that
 * won the race creates the file and then fills it (#2570).
 */
async function readSettledToken(waitForToken: boolean): Promise<string | null> {
  for (let i = 0; i < 5; i++) {
    const token = await readTokenFromFile().catch(() => undefined);
    if (token || (token === null && !waitForToken)) return token;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return readTokenFromFile();
}

/** The stored token, or null when there is none. Exits when the file stays unreadable. */
export async function readTokenAtStartup(): Promise<string | null> {
  try {
    return await readSettledToken(false);
  } catch (err) {
    console.error("[Tandem] FATAL: cannot read auth token file:", err);
    process.exit(1);
  }
}

export async function writeTokenToFile(token: string): Promise<string> {
  const filePath = getTokenFilePath();
  const dir = path.dirname(filePath);

  await fs.promises.mkdir(dir, { recursive: true });

  // Warn on Windows when data dir is not under %LOCALAPPDATA% — NTFS ACL
  // inheritance may not restrict access to the current user the way 0600 does.
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const normalizedDir = path.resolve(dir).toLowerCase();
      const normalizedLocal = path.resolve(localAppData).toLowerCase();
      if (!normalizedDir.startsWith(normalizedLocal)) {
        console.warn(
          `[Tandem] auth token dir is outside %LOCALAPPDATA% (${dir}); NTFS ACL inheritance may not restrict access to current user`,
        );
      }
    }
  }

  // O_EXCL first-write: on EEXIST, adopt the winner's token instead of overwriting.
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(filePath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      // Concurrent start won the race — read and adopt their token.
      const existing = await readSettledToken(true);
      if (existing) return existing;
      // File exists and stayed empty (a kill mid-write) — fall through to overwrite below.
      fh = await fs.promises.open(filePath, "w");
    } else {
      throw err;
    }
  }

  try {
    await fh.writeFile(token, "utf8");
    // Flushed: a token file torn by a power cut mints a new token at the next
    // start, stranding every client config that holds this one.
    await flushHandle(fh);
  } finally {
    await fh.close();
  }

  // Restrict read/write to owner on POSIX. On Windows, the mkdir + NTFS warning
  // above is the extent of our access control — chmod is a no-op there.
  if (process.platform !== "win32") {
    await fs.promises.chmod(filePath, 0o600);
  }

  return token;
}

/**
 * True when the token file at `getTokenFilePath()` is the one THIS process's
 * token actually came from (#1946).
 *
 * Mirrors `loadOrCreateToken`'s first branch exactly — including the trim —
 * and lives beside it so the mirroring stays reviewable. It does NOT unify the
 * codebase's env-token tests: three branches exist and already differ
 * (`loadOrCreateToken` below trims, `src/server/index.ts` is truthy-only, and
 * `mcp/routes/rotate-token.ts` is bare truthy with no trim). With
 * `TANDEM_AUTH_TOKEN="   "` this predicate reports the file authoritative
 * while rotate-token still answers 409 "Token is managed by Tauri" —
 * deliberate, since migrating that route would widen rotation to the
 * whitespace-env case on a security-sensitive path.
 *
 * On a desktop install the Tauri host injects the token from the OS keychain,
 * so the file has no reader and anything derived from it (e.g. /api/info's
 * `tokenRotatedAt`) describes a file this server never opened.
 */
export function tokenFileIsAuthoritative(): boolean {
  return !process.env.TANDEM_AUTH_TOKEN?.trim();
}

// Priority: env var (Tauri injects before sidecar spawn) → existing file → generate+persist.
// Returns the token string. Exits with code 1 on unrecoverable failure. Return type will be
// widened to string|null in PR b when CLI loopback-only mode may proceed token-less.
export async function loadOrCreateToken(): Promise<string> {
  // Tauri passes the token via env before spawning the sidecar.
  const envToken = process.env.TANDEM_AUTH_TOKEN;
  if (envToken && envToken.trim().length > 0) {
    console.error("[Tandem] auth token loaded from env");
    return envToken.trim();
  }

  const existing = await readTokenAtStartup();
  if (existing) {
    console.error("[Tandem] auth token loaded from file");
    return existing;
  }

  // Generate exactly 32 bytes of CSPRNG — no fallback to pseudorandom.
  let raw: Buffer;
  try {
    raw = crypto.randomBytes(32);
  } catch (err) {
    console.error("[Tandem] FATAL: crypto.randomBytes failed:", err);
    process.exit(1);
  }

  const token = raw.toString("base64url");

  try {
    const written = await writeTokenToFile(token);
    console.error("[Tandem] auth token written to file");
    return written;
  } catch (err) {
    console.error("[Tandem] FATAL: cannot write auth token:", err);
    process.exit(1);
  }
}
