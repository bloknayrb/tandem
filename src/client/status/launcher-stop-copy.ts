import type { ActionsUnchecked, StartRefusal } from "../../shared/launcher/contract";
import type { AiIndicatorView } from "./status-ai-view";

/**
 * What Tandem says when Claude Code itself is why Tandem's Claude is stopped or
 * limited: another account (#2727), a refused start (#2339), or a safety check
 * that never ran (#2387, #2678). Shared by the empty state, the status bar and
 * Settings, so the three cannot tell different stories.
 */

/** The account question. Says what each answer does before it is chosen. */
export const ACCOUNT_CHANGED_TEXT =
  "Claude Code is now using a different account or API key than this conversation started with, so Tandem's Claude is waiting for you. Carrying on sends the earlier conversation to the account it uses now.";
export const CARRY_ON_LABEL = "Carry on with this conversation";
export const START_FRESH_LABEL = "Start a fresh conversation";

const RUN_CLAUDE = "Open a terminal, run claude, and follow what it says.";

/** What to do about a refused start. The saved conversation is always kept. */
const START_REFUSED_TEXT: Record<StartRefusal, string> = {
  update: "This version of Claude Code is too old to start. Update it, then try again.",
  "sign-in": `Claude Code needs you to sign in or accept something first. ${RUN_CLAUDE}`,
  config: `Claude Code can't start because one of its settings isn't valid. ${RUN_CLAUDE}`,
  organization:
    "Your organization's Claude Code settings didn't let it start. If that looks wrong, ask whoever manages them.",
  held: "Claude Code can't open this conversation, because another Claude Code session or its working folder is holding it. Close other Claude Code sessions, then try again.",
  other: `Claude Code wouldn't start. ${RUN_CLAUDE}`,
};

/** `null` is a refusal from a server that did not say which. */
export function startRefusedText(refusal: StartRefusal | null): string {
  return START_REFUSED_TEXT[refusal ?? "other"];
}

/** Settings' explanation of a Claude that can talk but not change anything. */
const ACTIONS_UNCHECKED_TEXT: Record<ActionsUnchecked, string> = {
  "no-check":
    "Tandem's Claude can read, comment and chat, but it can't open, edit or save documents. Claude Code safety-checks those actions, and that check isn't available here. The usual cause is a setting that turns off telemetry or feature flags, or a gateway that doesn't pass the check on.",
  "no-verdict":
    "Some of the last things Tandem's Claude tried to do didn't happen, because Claude Code's safety check gave no answer. Ask it to try again.",
};

/** The `no-check` text while `skipSafetyCheck` is on: editing works then. */
const NO_CHECK_SKIPPING_TEXT =
  "Claude Code's safety check isn't available here. With the choice below turned on, Tandem's Claude can still edit and save the documents that are open, but it can't open others. Open them yourself.";

export function actionsUncheckedText(cause: ActionsUnchecked, skipping: boolean): string {
  return skipping && cause === "no-check" ? NO_CHECK_SKIPPING_TEXT : ACTIONS_UNCHECKED_TEXT[cause];
}

const RUNNING_VIEWS: ReadonlySet<string> = new Set(["tandem-claude", "local-tandem-claude"]);

/** Adds the limit to the running Claude's hover text; every other view is as it was. */
export function withUncheckedNote(
  view: AiIndicatorView | null,
  unchecked: ActionsUnchecked | null,
): AiIndicatorView | null {
  if (view === null || unchecked === null || !RUNNING_VIEWS.has(view.dataState)) return view;
  const note = "Some of its actions couldn't be safety-checked. See Settings → AI Assistant.";
  return { ...view, title: `${view.title} ${note}`, ariaLabel: `${view.ariaLabel} ${note}` };
}
