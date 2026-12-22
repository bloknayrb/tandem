/**
 * `codex-wake.json`: whether Tandem may wake a Codex the user opened. On by
 * default (a missing file), with an off switch in Settings.
 *
 * A wake spends the user's OpenAI plan, so every doubt reads as off: a file
 * that cannot be read, is not this shape, or came from a later build. A switch
 * to off holds at once, saved or not. A switch to on holds only once saved.
 */

import path from "node:path";

import { atomicWriteConfigFile, readBoundedJsonFileSync } from "../integrations/storage.js";

export const CODEX_WAKE_FILE_NAME = "codex-wake.json";
const VERSION = 1;
/** Three short fields. Anything bigger is not this file. */
const MAX_BYTES = 4096;

interface Stored {
  enabled: boolean;
  /** The user has been told once that a comment woke Codex, and what it costs. */
  told: boolean;
}

function readStored(file: string): Stored {
  const parsed = readBoundedJsonFileSync(file, MAX_BYTES);
  if (parsed === null) return { enabled: true, told: false };
  const { version, enabled, told } = (typeof parsed === "object" ? parsed : {}) as Record<
    string,
    unknown
  >;
  return { enabled: version === VERSION && enabled === true, told: told === true };
}

export interface CodexWakeSetting {
  enabled(): boolean;
  /** Resolves to whether the change was saved. */
  set(enabled: boolean): Promise<boolean>;
  /** True the first time it is called on this computer. */
  claimFirstNotice(): boolean;
}

export function createCodexWakeSetting(base: string): CodexWakeSetting {
  const file = path.join(base, CODEX_WAKE_FILE_NAME);
  let current = readStored(file);
  let writes: Promise<unknown> = Promise.resolve();

  /** One write at a time, each of what is current when its turn comes. */
  const save = (next: () => Stored): Promise<boolean> => {
    const write = writes.then(async () => {
      try {
        await atomicWriteConfigFile(
          file,
          `${JSON.stringify({ version: VERSION, ...next() }, null, 2)}\n`,
        );
        return true;
      } catch (err) {
        const reason = (err as NodeJS.ErrnoException).code ?? "error";
        console.error(`[Codex] ${CODEX_WAKE_FILE_NAME} could not be saved (${reason}).`);
        return false;
      }
    });
    writes = write;
    return write;
  };

  /** Counts switches, so a save that finishes after a later one changes nothing. */
  let switches = 0;
  return {
    enabled: () => current.enabled,
    async set(enabled) {
      const mine = ++switches;
      if (!enabled) current = { ...current, enabled };
      const saved = await save(() => ({ ...current, enabled }));
      if (saved && mine === switches) current = { ...current, enabled };
      return saved;
    },
    claimFirstNotice() {
      if (current.told) return false;
      current = { ...current, told: true };
      void save(() => current);
      return true;
    },
  };
}
