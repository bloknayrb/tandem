/** The answers the launcher routes share when a request starts nothing. */

import type { Response } from "express";
import {
  LAUNCHER_ERROR_CLI_UNUSABLE,
  LAUNCHER_ERROR_CONVERSATION_UNAVAILABLE,
  LAUNCHER_ERROR_IN_PROGRESS,
  LAUNCHER_ERROR_NO_ACCOUNT_QUESTION,
  LAUNCHER_ERROR_NO_INTEGRATION,
  LAUNCHER_ERROR_NOT_AVAILABLE,
  LAUNCHER_ERROR_SHUTTING_DOWN,
  type LauncherUnavailableReason,
} from "../../shared/launcher/contract.js";
import type { RespawnResult } from "./supervisor-types.js";

/** A start that spawned nothing: no integration, or (#2199) no Claude Code
 * program to start (409, a running Claude left alone). */
export function sendNotSpawned(
  res: Response,
  why: Extract<RespawnResult, { spawned: false }>["why"],
): void {
  switch (why) {
    case "cli-unusable":
      res.status(409).json({
        error: "CONFLICT",
        code: LAUNCHER_ERROR_CLI_UNUSABLE,
        message: "Tandem can't find Claude Code to start. Install it from Connect AI.",
      });
      return;
    case "shutting-down":
      // #2358 PR 3a (ownership on only): a relaunch caught by shutdown.
      res.status(503).json({
        error: "SERVICE_UNAVAILABLE",
        code: LAUNCHER_ERROR_SHUTTING_DOWN,
        message: "Tandem is shutting down, so Claude was not started.",
      });
      return;
    case "no-integration":
      sendNoIntegration(res);
      return;
    case "no-account-question":
      res.status(409).json({
        error: "CONFLICT",
        code: LAUNCHER_ERROR_NO_ACCOUNT_QUESTION,
        message: "Claude isn't waiting for this choice any more, so nothing was changed.",
      });
      return;
    case "conversation-unavailable":
      res.status(409).json({
        error: "CONFLICT",
        code: LAUNCHER_ERROR_CONVERSATION_UNAVAILABLE,
        message:
          "Tandem can't find the earlier conversation or its folder any more. Start a fresh conversation instead.",
      });
      return;
    case "held-by-local-model":
      // #1123 A2: only a message start is held, and no route makes one (a
      // route's relaunch or start is the user's own, honoured during the
      // local period, R4.4). Unreachable here; named so the switch stays total.
      throw new Error("a launcher route never makes a message start");
    default: {
      const unreachable: never = why;
      throw new Error(`unhandled not-spawned reason ${String(unreachable)}`);
    }
  }
}

/** 404 for a relaunch / start-fresh whose plan found no launchable claude-code
 * entry (#2180). The message is shown to the user verbatim by the client's
 * launcher toast, so it says what to do. */
function sendNoIntegration(res: Response): void {
  res.status(404).json({
    error: "NOT_FOUND",
    code: LAUNCHER_ERROR_NO_INTEGRATION,
    message: "Claude Code isn't set up in Tandem yet. Use Connect AI to set it up.",
  });
}

export function sendBadRequest(res: Response, code: string, message: string): void {
  res.status(400).json({ error: "BAD_REQUEST", code, message });
}

/** The `LAUNCHER_NOT_AVAILABLE` 503 shape, emitted from two places
 * (`requireSupervisor` and the deferred-start route). One definition so the
 * `reason` field's disclosure posture is decided once rather than drifting
 * between them. */
export function sendNotAvailable(
  res: Response,
  reason: LauncherUnavailableReason,
  message: string,
): void {
  res.status(503).json({
    error: "SERVICE_UNAVAILABLE",
    code: LAUNCHER_ERROR_NOT_AVAILABLE,
    reason,
    message,
  });
}

export function sendInProgress(res: Response, message: string): void {
  res.status(429).json({
    error: "TOO_MANY_REQUESTS",
    code: LAUNCHER_ERROR_IN_PROGRESS,
    message,
  });
}
