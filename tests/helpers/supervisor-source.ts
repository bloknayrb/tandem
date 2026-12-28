import ts from "typescript";
import { SRC_FILES, stripComments } from "./src-tree.js";

/** `createSupervisor`'s own file: construction, the three wirings and the returned object. */
export const SUPERVISOR_ENTRY = "src/server/launcher/supervisor.ts";

/** The directory the rest of `launcher/supervisor.ts` was split into (tech-debt D4 step 1). */
export const SUPERVISOR_DIR = "src/server/launcher/supervisor";

/**
 * The files of {@link SUPERVISOR_DIR} in layer order: a file imports only files before it in
 * this list (`state.ts`'s three type-only imports of the `up` table's functions aside).
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the order against the resolved
 * import graph and holds this list against the directory, so a new file must be placed here.
 */
export const SUPERVISOR_LAYERS = [
  "events",
  "spawn-state",
  "state",
  "holds",
  "saved",
  "presence",
  "flags",
  "greeting-state",
  "settings-io",
  "turns",
  "plan",
  "output",
  "exit",
  "spawn",
  "run",
  "stop",
  "standby",
  "api",
].map((name) => `${SUPERVISOR_DIR}/${name}.ts`);

/** Every file under the directory, sorted by path, taken from the tree and not from a list. */
export const SUPERVISOR_DIR_FILES: readonly string[] = [...SRC_FILES.keys()]
  .filter((file) => file.startsWith(`${SUPERVISOR_DIR}/`))
  .sort();

/** The supervisor as it was when it was one file: the directory's files, then the entry. */
export const SUPERVISOR_FILES: readonly string[] = [...SUPERVISOR_DIR_FILES, SUPERVISOR_ENTRY];

/** `src/server/launcher/supervisor/turns.ts` to `turns`; the entry file to `supervisor`. */
export function supervisorShortName(file: string): string {
  return (file.split("/").pop() as string).replace(/\.ts$/, "");
}

function text(file: string): string {
  const found = SRC_FILES.get(file);
  if (found === undefined) throw new Error(`${file}: not in src/`);
  return found;
}

const IMPORT_STATEMENT = /^(?:import|export)\b[^;]*?\bfrom\s+"[^"]+";\n/gm;

/**
 * The supervisor's code as one text, comments stripped: every file in layer order, then the
 * entry, with import statements removed, so a count or a search over "the supervisor" reads the
 * same code it read when that was one file, and an import line never adds a mention.
 */
export function supervisorCodeNoComments(): string {
  codeNoComments ??= [
    ...SUPERVISOR_LAYERS,
    ...SUPERVISOR_DIR_FILES.filter((file) => !SUPERVISOR_LAYERS.includes(file)),
    SUPERVISOR_ENTRY,
  ]
    .map((file) => stripComments(text(file)).replace(IMPORT_STATEMENT, ""))
    .join("\n");
  return codeNoComments;
}
let codeNoComments: string | undefined;

/** The one supervisor file that declares the top-level name; throws on none or several. */
export function supervisorFileOf(name: string): string {
  const declares = new RegExp(
    `^(?:export )?(?:async )?(?:function|const|let|interface|type|class) ${name}\\b`,
    "m",
  );
  const hits = SUPERVISOR_FILES.filter((file) => declares.test(text(file)));
  if (hits.length !== 1) throw new Error(`${name}: declared in ${hits.length} supervisor files`);
  return hits[0];
}

/**
 * The text of one top-level function of the supervisor, from its `function` keyword to its
 * closing brace at column zero. Found by name across the files, so it does not matter which
 * file holds it; throws unless exactly one file declares it.
 */
export function supervisorFunction(name: string, opts: { comments?: boolean } = {}): string {
  const raw = text(supervisorFileOf(name));
  const body = opts.comments ? raw : stripComments(raw);
  const start = body.search(
    new RegExp(`^(?:export )?(?:async )?function ${name}(?:<[^>(]*>)?\\(`, "m"),
  );
  if (start < 0) throw new Error(`${name}: not a top-level function`);
  const end = body.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`${name}: no closing brace`);
  return body.slice(start, end + 2);
}

/** The innermost named function, method or class around `node`. */
function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isClassDeclaration(n)) {
      if (n.name) return n.name.getText();
    }
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      const p = n.parent;
      if (
        (ts.isVariableDeclaration(p) ||
          ts.isPropertyAssignment(p) ||
          ts.isPropertyDeclaration(p)) &&
        p.name
      ) {
        return p.name.getText();
      }
    }
  }
  return "<top>";
}

/**
 * Every node of the supervisor's files that `pick` keys, as `file/enclosingName:key`, sorted.
 * Parsed, so a comment or a string that mentions a name is never a site. Import declarations
 * are not visited: a name a file imports is not a use of it, and its uses in that file are.
 * That holds only while no supervisor file imports a sibling's name under another name or as
 * a namespace, which `supervisor-module-layers.test.ts` refuses.
 * `files` narrows or widens the scan (a planted file, in a pin's own negative).
 */
export function supervisorSites(
  pick: (node: ts.Node) => string | null,
  files: ReadonlyMap<string, string> = SUPERVISOR_SOURCES,
): string[] {
  const out: string[] = [];
  for (const [file, src] of files) {
    let parsed = files === SUPERVISOR_SOURCES ? parsedSources.get(file) : undefined;
    if (!parsed) {
      parsed = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
      if (files === SUPERVISOR_SOURCES) parsedSources.set(file, parsed);
    }
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) return;
      const key = pick(node);
      if (key !== null) out.push(`${supervisorShortName(file)}/${enclosingName(node)}:${key}`);
      ts.forEachChild(node, visit);
    };
    visit(parsed);
  }
  return out.sort();
}

const parsedSources = new Map<string, ts.SourceFile>();

/** The supervisor's files, path to text. */
export const SUPERVISOR_SOURCES: ReadonlyMap<string, string> = new Map(
  SUPERVISOR_FILES.map((file) => [file, text(file)]),
);

/** The two state objects' parameter names: `sup` (the supervisor's) and `sp` (one spawn's). */
const STATE_NAMES = ["sup", "sp"];

/**
 * The state field a node reads or writes, or null: `sup.field` and `sp.field`. What was a
 * closure variable of `createSupervisor` or `spawnOnce` is a field of one of the two.
 */
export function stateField(node: ts.Node): string | null {
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    STATE_NAMES.includes(node.expression.text)
  ) {
    return node.name.text;
  }
  return null;
}

/** A call's arguments without the leading state objects every supervisor function takes. */
export function callArguments(call: ts.CallExpression): string[] {
  const args = call.arguments.map((a) => a.getText());
  while (args.length > 0 && STATE_NAMES.includes(args[0])) args.shift();
  return args;
}
