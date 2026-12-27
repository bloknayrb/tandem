/**
 * The child's argument list and the spawn path's small helpers, plus the test
 * the standby watch uses for an event that starts Tandem's Claude.
 */
import { randomBytes } from "node:crypto";
import os from "node:os";
import type { TandemEvent } from "../../shared/events/types.js";
import type {
  ClaudeCodeIntegration,
  IntegrationConfig,
} from "../../shared/integrations/contract.js";
import { claudeStreamJsonFlags } from "../../shared/launcher/claude-flags.js";
import { ALLOW_ACCOUNT_SWITCH_FLAG } from "./cli-verdicts.js";
import { resolveSafeCwd } from "./safe-cwd.js";

/**
 * The events ownership adds to the standby watch (#2358 PR 3b-2b2; Bryan,
 * 2026-11-17: "Yes, a comment starts it" and "Yes, any thread reply"): a new
 * user comment, with or without a suggestion, and any user thread reply.
 * Never a highlight, and never a synthetic wake (the Solo release and the
 * switch back carry no document). The caller has already applied the Solo
 * gate, `hideFromAI`, the licence and the local period
 * (`wasForwardedExternally`), and notes never reach a forwarded event. This
 * answers only "might the user be asking Claude for something"; whether it is
 * Tandem's Claude's work is the waiting decision's, asked by the pass.
 */
export function isOwnershipStartEvent(event: TandemEvent): boolean {
  if (event.type === "annotation:created") {
    return event.payload.annotationType === "comment" && Boolean(event.documentId);
  }
  return event.type === "annotation:reply" && event.payload.replyAuthor === "user";
}

/** An error's constructor name only, for the 3b-2a log lines: a decision
 *  supplied by another module may throw a message carrying a document or
 *  session id, which the log sink does not redact. */
export function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/** Mint an owner handle: `th_` + 32 base64url characters from 24 random bytes. */
export function mintOwnerHandle(): string {
  return `th_${randomBytes(24).toString("base64url")}`;
}

/** The claude-code entry the supervisor will actually launch. `apply: "skip"`
 * means configured-but-disabled, so such an entry is not a launch candidate.
 *
 * Named and shared so the read (`readIntegration`) and the durable write
 * (`persistWorkingDirectory`) cannot drift: a mismatch would persist into an
 * entry the launcher never reads. `makeWorkingDirHandler` (api-routes.ts)
 * deliberately does NOT use this — see `persistWorkingDirectory`. */
export function isLaunchableClaudeCode(i: IntegrationConfig): i is ClaudeCodeIntegration {
  return i.kind === "claude-code" && i.apply !== "skip";
}

/** The last-resort working directory, canonicalized.
 *
 * `resolveCwd`'s other exit realpaths via `resolveSafeCwd`, and `plan.cwd` is
 * written verbatim into `launcher-session.json` and then compared by
 * `sessionCwdMatches`, whose contract is "both sides are realpath'd". A raw
 * `os.homedir()` breaks exactly that invariant on any host where $HOME is
 * reached through a symlink (enterprise NFS, a macOS data volume), so the
 * bare-restart spelling and the override spelling of the same folder compare
 * unequal — discarding a live conversation, and oscillating, because a
 * crash-restart lands on one spelling and an explicit restart on the other.
 *
 * `?? os.homedir()` preserves today's behaviour for the pathological case
 * where home itself does not resolve to a directory. */
export function homeCwd(): string {
  return resolveSafeCwd(os.homedir()) ?? os.homedir();
}

/**
 * Full argument vector handed to the `claude` binary, in order.
 *
 * Module-scope and exported (mirroring `resolveSafeCwd` in safe-cwd.ts) so the wire
 * shape can be asserted without spawning anything: this vector IS the
 * launcher's half of the CLI contract, and #1267 changed it with no coverage.
 * Takes only the two fields it reads so callers/tests don't have to construct
 * a whole `SpawnPlan`.
 */
export function buildClaudeArgs(
  plan: { sessionId: string; resuming: boolean; allowAccountSwitch?: boolean },
  run?: { mcpConfigPath: string; settingsPath: string },
  skipSafetyCheck = false,
): string[] {
  const args = claudeStreamJsonFlags(skipSafetyCheck);
  // The run files (#2358 PR 3a, R1.7), only for a spawn whose files were
  // written (ownership on): always paths, never inline JSON, because argv is
  // visible to other users on the machine. The session flag stays last.
  if (run) args.push("--mcp-config", run.mcpConfigPath, "--settings", run.settingsPath);
  // --resume replays an existing conversation; --session-id names a new one.
  // Passing both is an error, so this is strictly either/or.
  if (plan.resuming) {
    if (plan.allowAccountSwitch) args.push(ALLOW_ACCOUNT_SWITCH_FLAG);
    args.push("--resume", plan.sessionId);
  } else {
    args.push("--session-id", plan.sessionId);
  }
  return args;
}
