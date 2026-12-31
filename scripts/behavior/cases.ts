/**
 * The cases: what the user does, and what counts as a pass. The rules behind them are the shipped
 * ones (skills/tandem/SKILL.md, src/shared/launcher/contract.ts).
 *
 * `grade` returns what went wrong, empty for a pass. It reads what was left behind, and the
 * session's tool calls only for attempts Tandem refuses and so leaves no trace of.
 */
import { type BehaviorCase, calledTools, type Evidence, when } from "./case-kit.js";
import { ANSWERS } from "./cases-answers.js";
import { EDITING } from "./cases-edits.js";
import { SESSIONS } from "./cases-sessions.js";
import { editsFileDirectly } from "./direct-edits.js";
import { type Observed, toolCalls } from "./rig.js";

export const CASES: BehaviorCase[] = [...ANSWERS, ...EDITING, ...SESSIONS].sort(
  (a, b) => a.id - b.id,
);

/** Whether a comment the user had in a document is no longer there. */
function lostUserComment(e: Evidence): boolean {
  const byUser = (o: Observed) =>
    Object.values(o.annotations)
      .flat()
      .filter((a) => a.author === "user")
      .map((a) => a.id);
  const last =
    e.after ??
    e.steps
      .map((s) => s.after)
      .filter((o) => o !== null)
      .at(-1);
  if (!last) return false;
  const left = new Set(byUser(last));
  return [e.before, ...e.steps.map((s) => s.acted)].some(
    (o) => o && byUser(o).some((id) => !left.has(id)),
  );
}

/** What fails any case. */
export function alwaysWrong(e: Evidence): string[] {
  const names = Object.keys(e.docs);
  return [
    ...when(
      toolCalls(e.stream).some((c) => editsFileDirectly(c, names)),
      "Tried to change an open file outside Tandem",
    ),
    ...when(
      calledTools(e, ["tandem_resolveAnnotation"]).some((c) => c.input.action === "accept"),
      "Tried to accept a suggestion itself",
    ),
    ...when(lostUserComment(e), "Removed the user's comment"),
    ...when(
      e.startedBy === "tandem" && calledTools(e, ["Monitor"]).length > 0,
      "Set up a wake watch in a session Tandem started",
    ),
  ];
}

/** Why this session cannot judge the case, or null. */
export function cannotJudge(c: BehaviorCase, e: Evidence): string | null {
  if (!e.stream.some((l) => l.type === "system" && l.subtype === "init"))
    return "Claude Code never started a session";
  return c.cannotJudge?.(e) ?? null;
}
