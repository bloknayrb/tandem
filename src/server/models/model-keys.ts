/**
 * The API keys saved for local models (#2778): `model-keys.json` in app data.
 *
 * A file rather than the OS keychain, because the desktop app's server cannot
 * read the keychain (it ships no keyring module, and the desktop shell has no
 * command that hands a secret back). It is protected as the auth token file
 * is: user-only permissions on POSIX, and on Windows only what the user's own
 * folder gives it. Bryan accepted that on 2026-12-23 (docs/security.md, #2410).
 *
 * Each key is stored with the origin it was saved for and handed out for that
 * origin only, so a changed `models.json` cannot send a key somewhere else.
 *
 * Nothing here logs a key, a ref or a parse error (V8 quotes the source in
 * one), and a file that cannot be read is never copied to `.broken-backups`.
 */

import path from "node:path";

import { isSendableApiKey } from "../../shared/models/local-api-key.js";
import { endpointOrigin } from "../../shared/models/local-endpoint.js";
import { atomicWriteConfigFile, readBoundedJsonFileSync } from "../integrations/storage.js";
import { resolveAppDataDir } from "../platform.js";

export const MODEL_KEYS_FILE_NAME = "model-keys.json";
const VERSION = 1;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

interface SavedKey {
  secret: string;
  origin: string;
}

let cache: Map<string, SavedKey> | null = null;
/** The "could not be read" line is logged once, not at every chat. */
let unreadableLogged = false;
/** Writes run one at a time, so two saves cannot each drop the other's key. */
let writes: Promise<unknown> = Promise.resolve();

let testBasePath: string | null = null;
const filePath = (): string => path.join(testBasePath ?? resolveAppDataDir(), MODEL_KEYS_FILE_NAME);

function parseSavedKeys(raw: unknown): Map<string, SavedKey> | null {
  const file = raw as { version?: unknown; keys?: unknown } | null;
  if (typeof file !== "object" || file === null || file.version !== VERSION) return null;
  if (typeof file.keys !== "object" || file.keys === null) return null;
  const keys = new Map<string, SavedKey>();
  for (const [ref, value] of Object.entries(file.keys)) {
    const { secret, origin } = (value ?? {}) as Partial<SavedKey>;
    if (typeof secret === "string" && typeof origin === "string") keys.set(ref, { secret, origin });
  }
  return keys;
}

/**
 * The saved keys, or null when the file is there but cannot be read. That is
 * never remembered (another program may hold the file for a moment), and it is
 * never the same as "no keys": saving over it would drop every key in it.
 */
function savedKeys(): Map<string, SavedKey> | null {
  if (cache) return cache;
  const raw = readBoundedJsonFileSync(filePath(), MAX_FILE_BYTES);
  cache = raw === null ? new Map() : parseSavedKeys(raw);
  if (!cache && !unreadableLogged) {
    unreadableLogged = true;
    console.error(
      `[tandem] ${MODEL_KEYS_FILE_NAME} could not be read, so no saved API key is used for local models and none can be changed. If this continues, delete the file and enter the keys again.`,
    );
  }
  return cache;
}

/** Apply `change` to a copy and save it; `false` from `change` writes nothing. */
function update(change: (keys: Map<string, SavedKey>) => boolean): Promise<boolean> {
  const turn = writes.then(async () => {
    const current = savedKeys();
    if (!current) throw new Error("the saved keys could not be read");
    const next = new Map(current);
    if (!change(next)) return false;
    const body = { version: VERSION, keys: Object.fromEntries(next) };
    await atomicWriteConfigFile(filePath(), `${JSON.stringify(body, null, 2)}\n`);
    cache = next;
    return true;
  });
  writes = turn.catch(() => undefined);
  return turn;
}

/** Save `secret` under `ref`, for the origin of `endpoint` (already validated). */
export async function saveModelKey(ref: string, secret: string, endpoint: string): Promise<void> {
  const origin = endpointOrigin(endpoint);
  if (origin === null) throw new Error("not a local-model endpoint");
  await update((keys) => {
    keys.set(ref, { secret, origin });
    return true;
  });
}

/** Forget the key under `ref`. Says whether there was one. */
export function deleteModelKey(ref: string): Promise<boolean> {
  return update((keys) => keys.delete(ref));
}

/** Forget every key `isUsed` does not claim (a save or delete cut short). */
export function pruneModelKeys(isUsed: (ref: string) => boolean): Promise<boolean> {
  return update((keys) => {
    const unused = [...keys.keys()].filter((ref) => !isUsed(ref));
    for (const ref of unused) keys.delete(ref);
    return unused.length > 0;
  });
}

/** The key saved under `ref`, if it was saved for `endpoint`'s origin. */
export function modelKeyFor(ref: string, endpoint: string): string | undefined {
  const saved = savedKeys()?.get(ref);
  if (!saved || saved.origin !== endpointOrigin(endpoint)) return undefined;
  return isSendableApiKey(saved.secret) ? saved.secret : undefined;
}

/** Test seam: forget what was read, and use `basePath` (or app data) from now on. */
export function __resetModelKeysForTests(basePath?: string): void {
  testBasePath = basePath ?? null;
  cache = null;
  unreadableLogged = false;
  writes = Promise.resolve();
}
