import { ACP_AGENT_NAMES, type AcpAgentKind, type AcpErrorCode } from "./contract.js";

/** Why the managed agent is not running, in words (ADR-060). One set for the
 *  notice and for the status, and never anything the agent wrote itself. */

type StoppedText = Partial<Record<AcpErrorCode, string>>;

const stoppedTexts = (name: string): StoppedText => ({
  "cli-missing": `${name} was not found on this computer, so it could not start.`,
  "cli-unusable": `${name} was found but could not be started.`,
  "reaper-missing": `A part of Tandem that runs ${name} is missing. Reinstall Tandem.`,
  "needs-desktop-app": `Only the Tandem desktop app can run ${name} for you. With this install, open ${name} yourself and connect it with Tandem's setup wizard.`,
  "bridge-missing": `A part of Tandem that runs ${name} is missing. Reinstall Tandem.`,
  "config-unreadable": `Tandem could not read how ${name} is set up, so ${name} was not started. The details in Settings say how to check.`,
  "config-conflict": `${name}'s own settings would give it more than Tandem allows, so ${name} was not started. The details in Settings say what to change.`,
  "policy-not-applied": `${name} did not keep to the limits Tandem set for it, so Tandem stopped it.`,
  "stop-failed": `${name} did not close. End it in your system's task manager, then try again.`,
  "workdir-not-empty": `Tandem's working folder for ${name} has files in it, so ${name} was not started. The details in Settings name the folder.`,
  "bind-failed": `${name} started but did not connect to Tandem, so Tandem stopped it.`,
});

const STOPPED: Record<AcpAgentKind, StoppedText> = {
  opencode: {
    ...stoppedTexts("OpenCode"),
    "install-unfinished":
      "OpenCode's npm install did not finish: its install script did not run. The details in Settings have the command that finishes it.",
    "unsupported-version":
      "This version of OpenCode does not work with Tandem. Tandem works with OpenCode 1 and 2.",
    "usage-limit":
      "OpenCode's model provider refused: a usage limit is reached, or the credit has run out. Wait for the limit to reset, or choose another model in OpenCode. OpenCode's free models can give this answer here even when they work in OpenCode itself. Then press Start in Settings.",
    "auth-required":
      "OpenCode could not use its model provider: it isn't signed in, or its key is missing, wrong or expired. Sign in or replace the key in OpenCode, then try again.",
  },
  codex: {
    ...stoppedTexts("Codex"),
    "unsupported-version":
      "Tandem has not been tested with this version of Codex, so Codex was not started. The details in Settings name the version that works.",
    "usage-limit":
      "Codex has used up what your OpenAI plan or spending limit allows for now. Wait for the limit to reset, or raise it. Then press Start in Settings.",
    "auth-required": "Codex is not signed in. Run “codex login” in a terminal, then try again.",
  },
};

/** A code this version does not know reads as an unexpected stop. */
export function acpStoppedText(code: string | undefined, agent: AcpAgentKind): string {
  const texts = STOPPED[agent];
  const known =
    code !== undefined && Object.hasOwn(texts, code) ? texts[code as AcpErrorCode] : undefined;
  return (
    known ?? `${ACP_AGENT_NAMES[agent]} stopped unexpectedly. Use Start in Settings to try again.`
  );
}
