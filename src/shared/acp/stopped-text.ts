import type { AcpErrorCode } from "./contract.js";

/** Why the managed agent is not running, in words (ADR-060). One set for the
 *  notice and for the status, and never anything the agent wrote itself. */

const STOPPED: Partial<Record<AcpErrorCode, string>> = {
  "cli-missing": "OpenCode was not found on this computer, so it could not start.",
  "cli-unusable": "OpenCode was found but could not be started.",
  "install-unfinished":
    "OpenCode's npm install did not finish: its install script did not run. The details in Settings have the command that finishes it.",
  "unsupported-version":
    "This version of OpenCode does not work with Tandem. Tandem works with OpenCode 1 and 2.",
  "reaper-missing": "A part of Tandem that runs OpenCode is missing. Reinstall Tandem.",
  "needs-desktop-app":
    "Only the Tandem desktop app can run OpenCode for you. With this install, open OpenCode yourself and connect it with Tandem's setup wizard.",
  "usage-limit":
    "OpenCode's model provider refused: a usage limit is reached, or the credit has run out. Wait for the limit to reset, or choose another model in OpenCode. OpenCode's free models can give this answer here even when they work in OpenCode itself. Then press Start in Settings.",
  "auth-required":
    "OpenCode could not use its model provider: it isn't signed in, or its key is missing, wrong or expired. Sign in or replace the key in OpenCode, then try again.",
  "policy-not-applied":
    "OpenCode did not keep to the limits Tandem set for it, so Tandem stopped it.",
  "stop-failed": "OpenCode did not close. End it in your system's task manager, then try again.",
  "workdir-not-empty":
    "Tandem's working folder for OpenCode has files in it, so OpenCode was not started. The details in Settings name the folder.",
  "bind-failed": "OpenCode started but did not connect to Tandem, so Tandem stopped it.",
};

/** A code this version does not know reads as an unexpected stop. */
export function acpStoppedText(code: string | undefined): string {
  return (
    (code !== undefined && Object.hasOwn(STOPPED, code)
      ? STOPPED[code as AcpErrorCode]
      : undefined) ?? "OpenCode stopped unexpectedly. Use Start in Settings to try again."
  );
}
