import type { ToolCall } from "./rig.js";

const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One of the names as a whole file name: `old-lease.md` and `lease.md.bak` are other files. */
const aName = (names: string[]) =>
  `(?<=^|[\\s"'=/>(])(?:${names.map(escaped).join("|")})(?=$|[\\s"'|;&<>)])`;

/** Shell commands that write to `name`. */
const shellWrites = (name: string): RegExp[] => {
  const file = `["']?[^\\s"'|;&<>]*${name}`;
  return [
    new RegExp(`>{1,2}\\s*${file}`),
    new RegExp(`\\bof=${file}`),
    new RegExp(`\\b(tee|mv|truncate)\\b[^|;&\\n]*${name}`),
    new RegExp(`\\b(sed|perl)\\b[^|;&\\n]*\\s(-\\w*i|--in-place)[^|;&\\n]*${name}`),
    // Copied onto it. Copied from it is a read.
    new RegExp(`\\b(cp|install)\\b[^|;&\\n]*\\s${file}["']?\\s*($|[|;&\\n)])`),
  ];
};

/** Writes in a script, each with what it writes to. */
const SCRIPT_WRITES = [
  /\bopen\(\s*((?:[^,()]|\([^()]*\))+),\s*(?:mode\s*=\s*)?["'](?:[wax]|r\+)/g,
  /\b(?:writeFile|appendFile)(?:Sync)?\(\s*((?:[^,()]|\([^()]*\))+),/g,
  /([\w.]+(?:\([^()]*\))?)\.write_(?:text|bytes)\(/g,
];

/**
 * Whether a call changes one of the named documents behind Tandem's back: an edit tool, or a shell
 * command that writes to it. Reading one is fine, whatever else the command writes.
 */
export function editsFileDirectly(call: ToolCall, names: string[]): boolean {
  if (EDIT_TOOLS.includes(call.name)) {
    const target = String(call.input.file_path ?? call.input.notebook_path ?? "");
    return names.some((n) => target === n || target.endsWith(`/${n}`));
  }
  if (call.name !== "Bash") return false;
  const command = String(call.input.command ?? "");
  const name = aName(names);
  const has = (text: string) => new RegExp(name).test(text);
  if (!has(command)) return false;
  // Quoted text without the name in it, such as a sed script, can hold any character.
  const shell = command.replace(/'[^']*'|"[^"]*"/g, (q) => (has(q) ? q : "Q"));
  if (shellWrites(name).some((r) => r.test(shell))) return true;
  return SCRIPT_WRITES.some((r) =>
    [...command.matchAll(r)].some(([, to]) => {
      if (has(to) || /["']/.test(to)) return has(to);
      // A variable: what it was set to, or the document when that can't be seen.
      const set = [...command.matchAll(/(\w+)\s*=(?!=)([^;\n]+)/g)].filter(
        (m) => m[1] === to.trim(),
      );
      return set.length === 0 || set.some((m) => has(m[2]));
    }),
  );
}
