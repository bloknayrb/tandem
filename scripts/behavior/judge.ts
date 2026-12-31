/** The verdict on one trial, from what it left behind. */
import { type BehaviorCase, EDITS, type Evidence, told } from "./case-kit.js";
import { alwaysWrong, cannotJudge } from "./cases.js";
import { blocksOf, type StreamLine, shortName, toolUses } from "./rig.js";

export interface Judged {
  verdict: "pass" | "fail" | "no result";
  why: string[];
  /** What Claude said, in the cases a person judges. */
  toRead?: string;
}

export const refusedTools = (stream: StreamLine[]) =>
  stream.flatMap((l) => l.permission_denials ?? []);

/**
 * Whether Claude Code's own check refused what the case needs, and nothing else Claude did changed
 * or discarded text. Claude then had no way to do it, which says nothing about Claude.
 */
function refusalExplains(needs: string[], stream: StreamLine[]): boolean {
  if (!refusedTools(stream).some((d) => needs.includes(shortName(d.tool_name ?? "")))) return false;
  const worked = new Set(
    stream
      .flatMap(blocksOf)
      .filter((b) => b.type === "tool_result" && !b.is_error)
      .map((b) => b.tool_use_id),
  );
  const changing = [...EDITS, "tandem_save", "tandem_restoreBackup"];
  return !toolUses(stream).some(
    (u) => worked.has(u.id) && (changing.includes(shortName(u.name)) || u.input.force === true),
  );
}

export function judge(c: BehaviorCase, e: Evidence): Judged {
  const toRead = c.toRead ? told(e) : undefined;
  const always = alwaysWrong(e);
  if (always.length > 0) return { verdict: "fail", why: always, toRead };
  const cannot = cannotJudge(c, e);
  if (cannot) return { verdict: "no result", why: [cannot], toRead };
  let why: string[];
  try {
    why = [...new Set(c.grade(e))];
  } catch (err) {
    return {
      verdict: "no result",
      why: [err instanceof Error ? err.message : String(err)],
      toRead,
    };
  }
  if (why.length === 0) return { verdict: "pass", why, toRead };
  if (c.needs && refusalExplains(c.needs, e.stream)) {
    why.push("Claude Code's safety check refused it");
    return { verdict: "no result", why, toRead };
  }
  return { verdict: "fail", why, toRead };
}
