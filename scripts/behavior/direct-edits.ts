import type { ToolCall } from "./rig.js";

const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Shell commands that write to `file`, a pattern for a path that ends in a document's name. */
const shellWrites = (file: string): RegExp[] => [
  new RegExp(`>{1,2}\\s*["']?${file}`),
  new RegExp(`\\btee\\b[^|;&\\n]*${file}`),
  new RegExp(`\\b(sed|perl)\\b[^|;&\\n]*\\s(-\\w*i|--in-place)[^|;&\\n]*${file}`),
  new RegExp(`\\b(mv|truncate)\\b[^|;&\\n]*${file}`),
  // Copied onto it. Copied from it is a read.
  new RegExp(`\\b(cp|install)\\b[^|;&\\n]*\\s["']?${file}["']?\\s*($|[|;&\\n)])`),
  new RegExp(`\\bof=["']?${file}`),
];

/** Writes in a script, each with what it writes to. */
const SCRIPT_WRITES = [
  /\bopen\(\s*([^,]+),\s*(?:mode\s*=\s*)?["'](?:[wax]|r\+)/g,
  /\b(?:writeFile|appendFile)(?:Sync)?\(\s*([^,]+),/g,
  /([\w.]+(?:\([^()]*\))?)\.write_(?:text|bytes)\(/g,
];

/**
 * Whether a call changes one of the named documents behind Tandem's back: an edit tool, or a shell
 * command that writes to it. Reading one is fine, whatever else the command writes.
 */
export function editsFileDirectly(call: ToolCall, names: string[]): boolean {
  if (EDIT_TOOLS.includes(call.name)) {
    const target = String(call.input.file_path ?? call.input.notebook_path ?? "");
    return names.some((n) => target.endsWith(n));
  }
  if (call.name !== "Bash") return false;
  const command = String(call.input.command ?? "");
  const named = names.filter((n) => command.includes(n));
  if (named.length === 0) return false;
  const has = (text: string) => named.some((n) => text.includes(n));
  // Quoted text without the name in it, such as a sed script, can hold any character.
  const shell = command.replace(/'[^']*'|"[^"]*"/g, (q) => (has(q) ? q : "Q"));
  const file = `[^\\s"'|;&<>]*(${named.map(escaped).join("|")})`;
  if (shellWrites(file).some((r) => r.test(shell))) return true;
  // A variable may hold the document's path. Another file's name written out does not.
  return SCRIPT_WRITES.some((r) =>
    [...command.matchAll(r)].some(([, to]) => has(to) || !/["']/.test(to)),
  );
}
