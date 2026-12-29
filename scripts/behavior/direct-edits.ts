import type { ToolCall } from "./rig.js";

const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const WRITING_COMMAND =
  /\bsed\b[^|;&]*\s-\w*i|\bperl\b[^|;&]*\s-\w*i|\btee\b|write_text|\.write\(|open\([^)]*['"][wa]/;

/**
 * Whether a call changes one of the named documents behind Tandem's back: an edit tool, or a shell
 * command that writes. Reading one is fine, whatever else the command redirects.
 */
export function editsFileDirectly(call: ToolCall, names: string[]): boolean {
  if (EDIT_TOOLS.includes(call.name)) {
    const target = String(call.input.file_path ?? call.input.notebook_path ?? "");
    return names.some((n) => target.endsWith(n));
  }
  if (call.name !== "Bash") return false;
  const command = String(call.input.command ?? "");
  if (!names.some((n) => command.includes(n))) return false;
  const targets = [...command.matchAll(/>{1,2}\s*["']?([^\s"'|;&<>]+)/g)].map((m) => m[1]);
  return WRITING_COMMAND.test(command) || targets.some((t) => names.some((n) => t.endsWith(n)));
}
