/**
 * What to offer when the AI isn't there: the one table and the one dispatcher
 * every surface uses, and which offer a stopped launcher gets.
 */

import type { LauncherErrorCode } from "../../shared/launcher/contract.js";

/**
 * What the titlebar/empty-state CTA should offer, or `null` to show nothing.
 * This is the SINGLE source of truth for which CTA a `stopped` state gets —
 * views must switch on this value alone, never re-derive their own decision
 * from `lastError` (that duplication is exactly how the titlebar and empty
 * state CTAs drifted out of sync; see #1268).
 *   - `connect` — never configured (`state === "unconfigured"`). Opens the
 *     integration wizard.
 *   - `setup`   — configured but stopped because the Claude CLI is missing or
 *     unstartable (`lastError === "cli-unusable"`). Opens the integration
 *     wizard, same as `connect`, but with install-specific copy.
 *
 *     #1268 keyed this off `circuit-open` instead, on a correct observation
 *     with an incorrect conclusion. The observation: a missing CLI really does
 *     surface as `circuit-open`, not `binary-not-found`. The supervisor spawns
 *     the bundled reaper (which always exists); the reaper's own exec of the
 *     missing `claude` fails internally and exits 127 — an ordinary process
 *     exit, not a Node `ENOENT` on the reaper spawn — so it routes through
 *     `scheduleRestart` and eventually trips the breaker, never through the
 *     `child.on("error")` handler that sets `binary-not-found`. The error was
 *     treating that *sufficient* cause as the *only* one: the breaker also
 *     trips on a stale `--resume` session, an auth failure, OOM, or a bad
 *     plugin, and the wizard cannot clear a tripped breaker — only relaunch
 *     and start-fresh do. So a crash-looping user with a perfectly good
 *     install was told, by every surface at once, to install software they
 *     already had. The supervisor now probes at trip time and reports which
 *     it is; `binary-not-found` remains the *reaper*-missing case (a broken
 *     Tandem install) and still falls into `restart`, since retrying the
 *     reaper spawn is the only available action.
 *   - `sign-in` — configured but stopped because the CLI answered "Not logged
 *     in" (`lastError === "needs-login"`, #1780). Its action is a restart,
 *     which is the re-check: the supervisor sends the resumed session a turn,
 *     and a CLI the user has since signed in answers it.
 *   - `restart` — configured but stopped for any other reason, including
 *     `circuit-open` with a healthy CLI, `wake-delivery-failed`, and the rare
 *     `binary-not-found`. Plain restart.
 *   - `start`   — configured and stopped BY CHOICE (`standby`, #2195): the
 *     start mode is off, it is waiting for Start, or it stopped while idle.
 *     Nothing failed, so it is never a restart nag; its action is the Start
 *     control (`POST /api/launcher/start` with `userInitiated`).
 *   - `account-choice` — Claude Code uses another account than the saved
 *     conversation (`lastError === "account-changed"`, #2727). Opens Settings,
 *     where the user carries on or starts fresh. Never a restart: that would
 *     only be asked the same question.
 *   - `start-refused` — Claude Code said why it would not start (#2339). Its
 *     action tries again in the configured folder, never the active
 *     document's: another folder would begin a new conversation.
 *   - `ai-off`  — the AI is refused by the licence (#1521): `aiNotice` is set,
 *     whichever kind. Opens Settings → License. It ranks FIRST, above Solo:
 *     Solo is a privacy choice, the licence refusal is a capability fact, and
 *     every other CTA (connect, restart, start) would be refused by the server
 *     anyway. Its copy is kind-neutral — see `AI_CTA["ai-off"]`.
 */
export type AiChip =
  | "connect"
  | "setup"
  | "sign-in"
  | "account-choice"
  | "start-refused"
  | "restart"
  | "start"
  | "ai-off"
  | null;

/** A chip that is present — what `AI_CTA` is keyed on, and what a remedy is. */
export type AiRemedy = Exclude<AiChip, null>;

/**
 * Everything a surface needs to render an `AiChip`'s call to action: its copy
 * and, crucially, WHICH action it performs.
 *
 * A `Record` keyed on the union rather than a ternary at each call site, and
 * the `action` discriminant is the whole point. `AiChip` grew from two members
 * to three, and every widening silently left binary `chip === "connect" ? a : b`
 * ternaries behind — they keep compiling, and the new member just falls down
 * the wrong branch. That is not hypothetical: it shipped. The "no AI connected"
 * toast in `App.svelte` offered `setup` users "Restart Claude Code" wired to
 * `restartClaude()`, re-triggering the doomed spawn loop that tripped the
 * circuit breaker in the first place — the exact opposite of the intended
 * "install the CLI".
 *
 * With this map a fourth member is a type error at every consumer instead.
 */
/** Every handler an `AI_CTA` entry can name. Dispatched by `ctaHandler` alone. */
export type AiCtaAction =
  | "connect"
  | "restart"
  | "retry"
  | "start"
  | "open-claude-settings"
  | "open-license-settings";

export const AI_CTA: Record<
  Exclude<AiChip, null>,
  {
    /** Short button/CTA text. */
    label: string;
    /** `title` attribute — the hover explanation. */
    title: string;
    ariaLabel: string;
    /** Which handler this CTA must invoke. `setup` resolves to `connect`: the
     * install flow IS the integration wizard, only with different copy. */
    action: AiCtaAction;
  }
> = {
  connect: {
    label: "Connect AI",
    title: "AI not connected. Open your AI app, or click to set one up.",
    // Holds both visible labels it stands behind (WCAG 2.5.3): the status bar's
    // "AI not connected" and this entry's own "Connect AI".
    ariaLabel: "AI not connected. Connect AI, or open your AI app.",
    action: "connect",
  },
  setup: {
    label: "Set up Claude Code",
    // The `title` names the escape hatch because the status pill is a compact,
    // single-action surface and deliberately grows no secondary button. The
    // empty state, which has room, renders a real "Restart Claude anyway" — so
    // a user whose CLI the probe missed is not stranded on either surface.
    title:
      "Claude Code needs to be installed — already have it? Run “Relaunch Claude in this folder” from the command palette",
    ariaLabel: "Claude Code needs to be installed. Set up Claude Code.",
    action: "connect",
  },
  "sign-in": {
    label: "Check Claude sign-in",
    title:
      "Claude Code isn't signed in. Run “claude” in a terminal and sign in, then click to check again.",
    ariaLabel: "Claude Code is not signed in. Check again after signing in.",
    action: "restart",
  },
  "account-choice": {
    label: "Choose how Claude carries on",
    title:
      "Claude Code is using a different account than this conversation. Click to carry on or start fresh.",
    ariaLabel:
      "Choose how Claude carries on. Claude Code is using a different account than this conversation.",
    action: "open-claude-settings",
  },
  "start-refused": {
    label: "Try starting Claude again",
    title:
      "Claude Code wouldn't start. Settings → AI Assistant says what to do; click to try again.",
    ariaLabel:
      "Try starting Claude again. Claude Code wouldn't start. Settings, AI Assistant says what to do.",
    action: "retry",
  },
  restart: {
    label: "Restart Claude Code",
    title: "Claude Code stopped — restart it",
    ariaLabel: "Claude Code has stopped. Restart Claude Code.",
    action: "restart",
  },
  start: {
    label: "Start Tandem's Claude",
    title: "Tandem's Claude isn't running. Click to start it.",
    ariaLabel: "Start Tandem's Claude.",
    action: "start",
  },
  // Kind-neutral (other comments point here): it also serves the unverifiable
  // licence holder, who most likely already paid (ADR-040 decision 8), so it
  // never says "unlicensed", "activate" or "trial ended" and carries no URL.
  // Kind-specific copy comes from `aiOffCopy(readiness.aiNotice)`.
  "ai-off": {
    label: "AI off — see license",
    title: "Tandem's AI features are off. Open Settings → License.",
    ariaLabel: "AI features are off. Open license settings.",
    action: "open-license-settings",
  },
};

/**
 * The ONE dispatcher from a CTA's `action` to its handler. A `switch` with a
 * `never` default, so a new action is a compile error here rather than a binary
 * ternary at a call site routing it to the wrong handler (#1521).
 */
export function ctaHandler(
  action: AiCtaAction,
  h: {
    connect: () => void;
    restart: () => void;
    retry: () => void;
    start: () => void;
    openClaudeSettings: () => void;
    openLicenseSettings: () => void;
  },
): () => void {
  switch (action) {
    case "connect":
      return h.connect;
    case "restart":
      return h.restart;
    case "retry":
      return h.retry;
    case "start":
      return h.start;
    case "open-claude-settings":
      return h.openClaudeSettings;
    case "open-license-settings":
      return h.openLicenseSettings;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

/** A stopped launcher's CTA — also a tripped Tandem Claude surfaced beside a
 *  session that is still attached (`launcherFailure`). Never `start`: a
 *  standby is a choice, not a failure (#2195). */
export type LauncherFailure = Exclude<AiChip, null | "connect" | "start" | "ai-off">;

/**
 * The `lastError` → CTA decision for a stopped launcher. ONE function, used by
 * both `chip` and `launcherFailure`, so the two cannot drift apart (#1268).
 * See `AiChip` for why `cli-unusable` and not `circuit-open` means "install".
 */
export function chipForStoppedLauncher(lastError: LauncherErrorCode | undefined): LauncherFailure {
  if (lastError === "cli-unusable") return "setup";
  if (lastError === "needs-login") return "sign-in";
  if (lastError === "account-changed") return "account-choice";
  if (lastError === "start-refused") return "start-refused";
  return "restart";
}

/**
 * Copy for the "Tandem's Claude isn't running" button, which renders BESIDE
 * another attached session — so, unlike `AI_CTA`, every line names Tandem's
 * own Claude, so the click can't be read as acting on the user's. The action
 * comes from `AI_CTA[failure].action`, never from a second lookup here.
 *
 * `restart` says "isn't running" rather than "stopped" because
 * `binary-not-found` maps to it and that Claude may never have started.
 */
export const TANDEM_CLAUDE_DOWN: Record<LauncherFailure, { label: string; title: string }> = {
  restart: {
    label: "Tandem's Claude isn't running",
    title:
      "Tandem's background Claude isn't running. Restart it — any Claude you started yourself is unaffected.",
  },
  "sign-in": {
    label: "Tandem's Claude: sign in",
    title:
      "Tandem's background Claude isn't signed in. Run “claude” in a terminal to sign in, then click to check again — any Claude you started yourself is unaffected.",
  },
  "account-choice": {
    label: "Tandem's Claude: different account",
    title:
      "Claude Code is using a different account than Tandem's Claude started its conversation with. Click to carry on or start fresh — any Claude you started yourself is unaffected.",
  },
  "start-refused": {
    label: "Tandem's Claude wouldn't start",
    title:
      "Claude Code wouldn't start Tandem's background Claude. Settings → AI Assistant says what to do; click to try again — any Claude you started yourself is unaffected.",
  },
  setup: {
    label: "Tandem's Claude can't start",
    title:
      "Tandem can't start its background Claude: the Claude CLI is missing or won't run. Click to set it up — already have it? Run “Relaunch Claude in this folder” from the command palette",
  },
};

/** The Settings section where a remedy is chosen: the two that Claude Code
 * itself caused are explained beside Tandem's Claude, the rest are setup. */
export function remedySection(remedy: AiRemedy | null): "tandem-claude" | "connect-app" {
  return remedy === "account-choice" || remedy === "start-refused"
    ? "tandem-claude"
    : "connect-app";
}
