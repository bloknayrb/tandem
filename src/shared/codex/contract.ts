/**
 * The wire shape of the "wake Codex" setting: whether Tandem may start a turn
 * in a Codex session the user opened themselves (ADR-054's note of 2026-12-22).
 */

/** `GET` reads the setting, `POST { enabled: boolean }` changes it. */
export const API_CODEX_WAKE = "/api/codex/wake";

/**
 * Why the last attempt to wake Codex did not work.
 *   - `not-found`: no `codex` program Tandem can start.
 *   - `failed`: the command ran and reported an error.
 */
export const CODEX_WAKE_PROBLEMS = ["not-found", "failed"] as const;
export type CodexWakeProblem = (typeof CODEX_WAKE_PROBLEMS)[number];

export interface CodexWakeResponse {
  enabled: boolean;
  /** How many Codex sessions Tandem could wake now. */
  sessions: number;
  /** Absent when the last attempt worked, or none was made. */
  problem?: CodexWakeProblem;
}

export interface CodexWakePostResponse extends CodexWakeResponse {
  /** False when it was not saved: the change holds for this run of Tandem only,
   *  or was refused, and then `enabled` is not what was asked for. */
  persisted: boolean;
}

/** The `code` a POST answers with when its body is not `{ enabled: boolean }`. */
export const ERROR_CODE_INVALID_CODEX_WAKE = "INVALID_CODEX_WAKE";
