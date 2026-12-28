import { IMPORTS } from "./import-graph.js";
import { filesMentioning, SRC_FILES, stripComments } from "./src-tree.js";

/** The directory `sessions/ownership.ts` was split into (tech-debt D2). */
export const OWNERSHIP_DIR = "src/server/ownership";

/**
 * The files of {@link OWNERSHIP_DIR} in layer order: a file imports only files before it in this
 * list. `tests/server/ownership-module-layers.test.ts` holds the order against the resolved
 * import graph and holds this list against the directory, so a new file must be placed here.
 */
export const OWNERSHIP_LAYERS = [
  "types",
  "decision-types",
  "seams",
  "state",
  "standing",
  "records",
  "start-or-wake",
  "changes",
  "published",
  "lifecycle",
  "decisions",
  "gates",
  "test-seams",
].map((name) => `${OWNERSHIP_DIR}/${name}.ts`);

/** Every file under the directory, sorted by path, taken from the tree and not from a list. */
export const OWNERSHIP_FILES: readonly string[] = [...SRC_FILES.keys()]
  .filter((file) => file.startsWith(`${OWNERSHIP_DIR}/`))
  .sort();

const IMPORT_STATEMENT = /^(?:import|export)\b[^;]*?\bfrom\s+"[^"]+";\n/gm;

/**
 * The ownership code as one text: every file of the directory in layer order with its import
 * statements removed, so a count or a search over "the ownership module" reads the same code it
 * read when that was one file, and an import line never adds a mention.
 */
export function ownershipCode(): string {
  code ??= OWNERSHIP_LAYERS.map((file) =>
    (SRC_FILES.get(file) as string).replace(IMPORT_STATEMENT, ""),
  ).join("\n");
  return code;
}
let code: string | undefined;

/** {@link ownershipCode} with comments stripped. */
export function ownershipCodeNoComments(): string {
  codeNoComments ??= OWNERSHIP_LAYERS.map((file) =>
    stripComments(SRC_FILES.get(file) as string).replace(IMPORT_STATEMENT, ""),
  ).join("\n");
  return codeNoComments;
}
let codeNoComments: string | undefined;

/** The one file of the directory that declares the top-level name; throws on none or several. */
export function ownershipFileOf(name: string): string {
  const declares = new RegExp(
    `^(?:export )?(?:async )?(?:function|const|let|interface|type) ${name}\\b`,
    "m",
  );
  const hits = OWNERSHIP_FILES.filter((file) => declares.test(SRC_FILES.get(file) as string));
  if (hits.length !== 1) throw new Error(`${name}: declared in ${hits.length} ownership files`);
  return hits[0];
}

/**
 * The text of one top-level function of the directory, from its `function` keyword to its
 * closing brace at column zero, comments stripped. Found by name across the directory, so it
 * does not matter which file holds it; throws unless exactly one file declares it.
 */
export function ownershipFunction(name: string): string {
  const text = stripComments(SRC_FILES.get(ownershipFileOf(name)) as string);
  const start = text.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"));
  if (start < 0) throw new Error(`${name}: not a top-level function`);
  const end = text.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`${name}: no closing brace`);
  return text.slice(start, end + 2);
}

/** Files outside the directory whose code names the identifier (comments stripped), sorted. */
export function namedOutsideOwnership(identifier: string): string[] {
  return filesMentioning(identifier, OWNERSHIP_FILES);
}

/** Files of the directory whose code names the identifier (comments stripped), sorted. */
export function namedInsideOwnership(identifier: string): string[] {
  return filesMentioning(identifier).filter((file) => OWNERSHIP_FILES.includes(file));
}

/** The switch's file: what a file that must not depend on ownership must not import either. */
export const OWNERSHIP_FLAG = "src/server/ownership-flag.ts";

/**
 * What the file imports, by resolved path, from the ownership directory or the switch. A
 * resolved-graph answer: a specifier's spelling (a `sessions/` prefix, an extension, a barrel)
 * cannot hide an import from it, which a regex over specifier text could not promise once the
 * module became a directory.
 */
export function ownershipImportsOf(file: string): string[] {
  const imports = IMPORTS.get(file);
  if (!imports) throw new Error(`${file}: not in the import graph`);
  return imports.filter((to) => to === OWNERSHIP_FLAG || OWNERSHIP_FILES.includes(to)).sort();
}
