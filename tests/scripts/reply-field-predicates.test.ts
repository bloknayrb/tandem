/**
 * Every read of a reply's `private` or `heldInSolo` field, or of a reply or
 * chat row's `inProgress` or `superseded` marker, in `src/` goes through its
 * fail-closed predicate, or is a counted allowlist row (#2594, #2625).
 *
 * The two bookkeeping markers fail toward "set" for a different harm: read as
 * unset, a malformed `inProgress` or `superseded` turned an acknowledgement
 * into a final answer, so the user's item read as handled and nobody answered
 * it. Both names are common words, so an unrelated object's field of the same
 * name (a request counter's `superseded`, a zod-checked tool argument) is an
 * allowlist row saying so, never a predicate call. `threadAnswered` is not in
 * the map: it is an event-payload field the server mints (`true as const`)
 * and never reads from storage.
 *
 * Replies are never sanitized: there is no `sanitizeReply`, observers hand a
 * reply over as a bare `map.get`, and a session restore writes the replies map
 * unvalidated. So a reader spelled `=== true`, `!== true` or plain truthiness
 * fails OPEN on a value stored as `"true"`, `1` or `null`, and a private reply
 * reaches Claude or the user's file. That happened twice (#2460
 * `replyPrivacyAllows`, #2481 `heldInSolo`) before this check existed.
 *
 * The check is an inventory, not a ban on particular comparisons: it finds
 * EVERY read of either field, whatever shape it takes —
 * `.x`, `?.x`, `["x"]`, a destructured `{ x }` / `{ x: alias }` key, and
 * `"x" in obj` — in `.ts` files (TypeScript's parser) and in `.svelte` files,
 * script and template alike (Svelte's parser, so HTML comments and strings are
 * never mistaken for code). A read is allowed only as a direct argument to its
 * own field's predicate (`private` → `isPrivateReplyMarker`, `heldInSolo` →
 * `isHeldInSoloMarker`, `inProgress` → `isInProgressMarker`, `superseded` →
 * `isSupersededMarker`, all in `src/shared/sanitize.ts`). `.tsx`, `.mts` and
 * `.cts` files go through the TypeScript scanner too (`isSourceFile`).
 * Anything else must be an ALLOWLIST row naming its file, a snippet of its
 * line, the exact number of matching reads and why it is safe. A new reader of
 * any shape turns this test red and forces that review.
 *
 * Writes are not reads: an assignment target (`x.private = …`) and an object
 * literal key (`{ private: true }`) are not matched, and neither is a zod
 * schema key (`annotations/schema.ts` normalises through the predicates by
 * review, not by this scan). What it cannot see: a field read through a
 * computed key held in a variable (`r[key]`, e.g. `THREAD_FIELDS` in
 * `thread-answers-trust.ts`, `CHAT_FIELD_CATEGORY` in `chat-client-undo.ts`),
 * an `Object.hasOwn(r, "x")` presence check (the strips in
 * `mcp/annotations.ts` and `session/manager.ts`), or a whole reply passed to
 * code outside `src/`. Today each of those detects presence or a change, or
 * strips the field; none decides its direction.
 */
import { posix } from "node:path";
import { parse as parseSvelte } from "svelte/compiler";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { hasExtension, isSourceFile } from "../helpers/source-extensions.js";
import { SRC_FILES } from "../helpers/src-tree.js";

/** Each field, and the one predicate a read of it may be an argument to. */
const PREDICATE_FOR: ReadonlyMap<string, string> = new Map([
  ["private", "isPrivateReplyMarker"],
  ["heldInSolo", "isHeldInSoloMarker"],
  ["inProgress", "isInProgressMarker"],
  ["superseded", "isSupersededMarker"],
]);

interface Hit {
  file: string;
  line: number;
  text: string;
}

interface AllowRow {
  file: string;
  snippet: string;
  count: number;
  reason: string;
}

const ALLOWLIST: AllowRow[] = [
  {
    file: "src/shared/sanitize.ts",
    snippet: "ann.heldInSolo === false",
    count: 1,
    reason:
      "Inside sanitizeAnnotation's normaliser: the one branch that keeps a literal false; every other value goes through isHeldInSoloMarker on the next line.",
  },
  {
    file: "src/server/annotations/held-in-solo.ts",
    snippet: "raw.heldInSolo === true",
    count: 1,
    reason:
      "The stamp's candidate filter: it decides whether to WRITE a real true, so a non-boolean marker is re-stamped (normalised), never released.",
  },
  {
    file: "src/server/annotations/reply-privacy.ts",
    snippet: "r.private !== true",
    count: 1,
    reason:
      "quarantineReplies' candidate filter: it decides whether to WRITE a real true, so a non-boolean is re-stamped (normalised), never released.",
  },
  {
    file: "src/server/annotations/projection.ts",
    snippet: "typeof reply.private",
    count: 1,
    reason:
      "Refusal telemetry after replyPrivacyAllows has already refused the reply: it records the value's type, decides nothing.",
  },
  {
    file: "src/server/mcp/routes/mode-release.ts",
    snippet: "heldInSolo: _dropped",
    count: 1,
    reason: "The release sweep destructures the marker away to delete it; the value is discarded.",
  },
  {
    file: "src/client/panels/annotation-actions.ts",
    snippet: "heldInSolo: _staleHeld",
    count: 1,
    reason: "Destructures a stale marker away before a rewrite; the value is discarded.",
  },
  {
    file: "src/server/acp/chat-stream.ts",
    snippet: "delete next.inProgress",
    count: 1,
    reason:
      "Finalizes a streamed ACP chat reply by deleting the inProgress marker; never reads or branches on its value.",
  },
  {
    file: "src/server/launcher/supervisor.ts",
    snippet: "query.inProgress === true",
    count: 1,
    reason:
      "The greeting classifier's query, built from the zod-checked tandem_reply argument; a real boolean, never a stored row.",
  },
  {
    file: "src/server/mcp/annotations.ts",
    snippet: "opts.inProgress ?",
    count: 1,
    reason:
      "A typed boolean option the reply tool passes from its zod-checked argument; never a stored row.",
  },
  {
    file: "src/server/mcp/annotations.ts",
    snippet: "inProgress: inProgressArg",
    count: 1,
    reason:
      "Destructures the zod-checked tandem_annotationReply argument (boolean | undefined); never a stored row.",
  },
  {
    file: "src/server/mcp/annotations.ts",
    snippet: "inProgress: _inProgress",
    count: 1,
    reason:
      "Destructures the field away to strip it from a reply handed out; the value is discarded.",
  },
  {
    file: "src/server/mcp/awareness.ts",
    snippet: "opts.inProgress === true",
    count: 1,
    reason:
      "Builds a NEW row from a typed boolean option; it writes the marker, it reads no stored row.",
  },
  {
    file: "src/server/mcp/awareness.ts",
    snippet: "replyTo, inProgress, documentId }, caller",
    count: 1,
    reason:
      "Destructures the zod-checked tandem_reply argument (boolean | undefined); never a stored row.",
  },
  {
    file: "src/server/mcp/channel-routes.ts",
    snippet: "replyTo, inProgress } = (req.body",
    count: 1,
    reason:
      "Destructures the request body; the next lines refuse a non-boolean with 400 before any use.",
  },
  {
    file: "src/server/sessions/ownership.ts",
    snippet: "request.inProgress === true",
    count: 1,
    reason:
      "The request its callers build from a zod-checked argument or a typeof-checked body; never a stored row.",
  },
  {
    file: "src/server/mcp/owned-op.ts",
    snippet: "!answering.inProgress",
    count: 1,
    reason:
      "`answering` is built by the reply tool (threadItemAnsweredBy plus the zod-checked argument); never a stored row.",
  },
  {
    file: "src/server/annotations/lifecycle.ts",
    snippet: '"inProgress" in thread',
    count: 1,
    reason:
      "Discriminates the internal ReplyThreadFields union threadFieldsFor builds; never a stored row.",
  },
  {
    file: "src/server/annotations/thread-answers-trust.ts",
    snippet: "inProgress: _inProgress",
    count: 1,
    reason:
      "Destructures the field away to strip it from an untrusted row; the value is discarded.",
  },
  {
    file: "src/server/session/manager.ts",
    snippet: "superseded: _superseded",
    count: 1,
    reason:
      "Destructures the field away to strip it from an untrusted chat row; the value is discarded.",
  },
  {
    file: "src/server/models/chat-answerer.ts",
    snippet: "result.superseded",
    count: 2,
    reason:
      "A request counter's result (a later chat-answerer request won), not a chat row's marker.",
  },
  {
    file: "src/server/models/api-routes.ts",
    snippet: "result.superseded",
    count: 1,
    reason: "The chat-answerer request counter's result, not a chat row's marker.",
  },
  {
    file: "src/client/hooks/useChatAnswerer.svelte.ts",
    snippet: 'result.kind === "answered" && result.superseded',
    count: 1,
    reason: "The client's chat-answerer request result, not a chat row's marker.",
  },
  {
    file: "src/client/hooks/useIntegrationWizard.svelte.ts",
    snippet: "superseded, stale",
    count: 1,
    reason: "The integration wizard's list of superseded keychain refs, not a chat row's marker.",
  },
  {
    file: "src/client/panels/AnnotationCardHeader.svelte",
    snippet: "annotation.heldInSolo",
    count: 1,
    reason:
      "Badge on an ANNOTATION, which sanitizeAnnotation has normalised to a real boolean; it draws a badge and gates nothing.",
  },
];

// ---------------------------------------------------------------------------
// Matchers
// ---------------------------------------------------------------------------

/** Builds a Hit from a source offset; line starts are computed once per file. */
function hitAt(source: string, file: string): (offset: number) => Hit {
  const lines = source.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.length + 1;
  }
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { file, line: lo + 1, text: lines[lo].trim() };
  };
}

/**
 * Predicate provenance (#2626 review): a call counts as the predicate only when
 * its name is the real one — declared in `sanitize.ts`, or imported from it
 * under its own name. A same-named local helper that does `=== true` would
 * otherwise launder a read, so any other declaration of either name is itself
 * a hit, and so is an import of either name from anywhere else.
 */
const SANITIZE_FILE = "src/shared/sanitize.ts";
/**
 * Does an import specifier, written in `file`, resolve to the real
 * `src/shared/sanitize.ts`? Resolved against the importing file, not matched by
 * its tail, so a look-alike `…/foo/shared/sanitize.ts` is not trusted.
 */
const importsSanitize = (file: string, specifier: string): boolean => {
  if (!specifier.startsWith(".")) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(file), specifier));
  return resolved.replace(/\.js$/, "").replace(/\.ts$/, "") === SANITIZE_FILE.replace(/\.ts$/, "");
};
const PREDICATE_NAMES = new Set(PREDICATE_FOR.values());
/** Where the fixtures pretend to live: one directory below `src/`. */
const FIXTURE_TS = "src/fixture/fixture.ts";

/** Is `field` read as an argument to its own, trusted predicate? */
const isOwnPredicate = (field: string, callee: string | undefined, trusted: Set<string>) =>
  callee !== undefined && PREDICATE_FOR.get(field) === callee && trusted.has(callee);

/** Reads of the fields in a TypeScript source, minus predicate arguments and writes. */
function scanTs(source: string, file = FIXTURE_TS): Hit[] {
  const kind = hasExtension(file, [".tsx"]) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const hits: Hit[] = [];
  const at = hitAt(source, file);
  const hit = (node: ts.Node) => hits.push(at(node.getStart(sf)));
  const trusted = new Set<string>(file === SANITIZE_FILE ? PREDICATE_NAMES : []);
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const spec of bindings.elements) {
      const imported = (spec.propertyName ?? spec.name).text;
      if (!PREDICATE_NAMES.has(imported)) continue;
      if (importsSanitize(file, stmt.moduleSpecifier.text) && spec.name.text === imported)
        trusted.add(imported);
      else hit(spec);
    }
  }
  // Any use of a predicate NAME other than calling it or importing it: a
  // declaration, parameter or destructured binding (each could shadow the real
  // one with a `=== true` helper), or the function passed around as a value.
  const misusesPredicateName = (node: ts.Node): boolean => {
    if (!ts.isIdentifier(node) || !PREDICATE_NAMES.has(node.text)) return false;
    const p = node.parent;
    if (ts.isCallExpression(p) && p.expression === node) return false;
    if (ts.isImportSpecifier(p)) return false; // the import pass above judges these
    return !(ts.isPropertyAccessExpression(p) && p.name === node);
  };
  const fieldName = (node: ts.Node): string | undefined => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
      return node.argumentExpression.text;
    return undefined;
  };
  // Climb through wrappers that do not change the value.
  const outer = (node: ts.Node): ts.Node => {
    let n = node;
    while (
      ts.isParenthesizedExpression(n.parent) ||
      ts.isAsExpression(n.parent) ||
      ts.isNonNullExpression(n.parent) ||
      ts.isSatisfiesExpression(n.parent) ||
      ts.isTypeAssertionExpression(n.parent)
    )
      n = n.parent;
    return n;
  };
  const allowed = (node: ts.Node, field: string): boolean => {
    const n = outer(node);
    const p = n.parent;
    if (
      ts.isCallExpression(p) &&
      ts.isIdentifier(p.expression) &&
      isOwnPredicate(field, p.expression.text, trusted) &&
      p.arguments.includes(n as ts.Expression)
    )
      return true;
    // A write: the access is the target of a plain assignment.
    if (
      ts.isBinaryExpression(p) &&
      p.left === n &&
      p.operatorToken.kind === ts.SyntaxKind.EqualsToken
    )
      return true;
    return false;
  };
  // Is this object literal the target of a destructuring assignment
  // (`({ private: p } = r)`, nested, or a `for (… of …)` head)?
  const isAssignmentPattern = (obj: ts.Node): boolean => {
    let n = obj;
    while (
      ts.isObjectLiteralExpression(n.parent) ||
      ts.isArrayLiteralExpression(n.parent) ||
      ts.isPropertyAssignment(n.parent) ||
      ts.isShorthandPropertyAssignment(n.parent) ||
      ts.isSpreadAssignment(n.parent) ||
      ts.isSpreadElement(n.parent) ||
      ts.isParenthesizedExpression(n.parent)
    )
      n = n.parent;
    const p = n.parent;
    if (ts.isBinaryExpression(p))
      return p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    return (ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === n;
  };
  const visit = (node: ts.Node): void => {
    if (file !== SANITIZE_FILE && misusesPredicateName(node)) hit(node);
    const name = fieldName(node);
    if (name !== undefined && PREDICATE_FOR.has(name) && !allowed(node, name)) hit(node);
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      PREDICATE_FOR.has(node.name.text) &&
      isAssignmentPattern(node.parent)
    )
      hit(node);
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && PREDICATE_FOR.has(key.text))
        hit(node);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      ts.isStringLiteralLike(node.left) &&
      PREDICATE_FOR.has(node.left.text)
    )
      hit(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

type EsNode = { type: string; start?: number; [k: string]: unknown };
const isNode = (v: unknown): v is EsNode =>
  typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";

/** Reads of the fields in a Svelte component: instance/module scripts and the template. */
function scanSvelte(source: string, file = "src/fixture/fixture.svelte"): Hit[] {
  const ast = parseSvelte(source, { modern: true }) as unknown as EsNode;
  const hits: Hit[] = [];
  const at = hitAt(source, file);
  const hit = (node: EsNode) => hits.push(at(node.start ?? 0));
  const memberField = (n: EsNode): string | undefined => {
    if (n.type !== "MemberExpression") return undefined;
    const prop = n.property as EsNode;
    if (!n.computed && prop.type === "Identifier") return prop.name as string;
    if (n.computed && prop.type === "Literal" && typeof prop.value === "string") return prop.value;
    if (n.computed && prop.type === "TemplateLiteral" && (prop.expressions as []).length === 0)
      return ((prop.quasis as EsNode[])[0].value as { cooked: string }).cooked;
    return undefined;
  };
  const WRAPPERS = new Set([
    "ChainExpression",
    "TSAsExpression",
    "TSNonNullExpression",
    "TSSatisfiesExpression",
    "ParenthesizedExpression",
  ]);
  // Provenance pre-pass: which predicate names are the real imports.
  const trusted = new Set<string>();
  const preSeen = new Set<object>();
  const pre = (n: EsNode): void => {
    if (preSeen.has(n)) return;
    preSeen.add(n);
    if (n.type === "ImportDeclaration") {
      const from = (n.source as EsNode).value;
      for (const spec of n.specifiers as EsNode[]) {
        if (spec.type !== "ImportSpecifier") continue;
        const imported = (spec.imported as EsNode).name as string;
        const local = (spec.local as EsNode).name as string;
        if (!PREDICATE_NAMES.has(imported)) continue;
        if (typeof from === "string" && importsSanitize(file, from) && local === imported)
          trusted.add(imported);
        else hit(spec);
      }
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === "parent" || k === "metadata") continue;
      if (Array.isArray(v)) {
        for (const c of v) if (isNode(c)) pre(c);
      } else if (isNode(v)) pre(v);
    }
  };
  pre(ast);
  const seen = new Set<object>();
  const ancestors: EsNode[] = [];
  const walk = (n: EsNode): void => {
    if (seen.has(n)) return;
    seen.add(n);
    // As in scanTs: a predicate name used other than as a call's callee or in
    // its import is a declaration, parameter, destructuring or value use.
    if (n.type === "Identifier" && PREDICATE_NAMES.has(n.name as string)) {
      const p = ancestors.at(-1);
      const isCallee = p?.type === "CallExpression" && p.callee === n;
      const isImport = p?.type === "ImportSpecifier";
      const isMemberName = p?.type === "MemberExpression" && p.property === n && !p.computed;
      if (!isCallee && !isImport && !isMemberName) hit(n);
    }
    const field = memberField(n);
    if (field !== undefined && PREDICATE_FOR.has(field)) {
      let i = ancestors.length - 1;
      let child: EsNode = n;
      while (i >= 0 && WRAPPERS.has(ancestors[i].type)) child = ancestors[i--];
      const p = ancestors[i];
      const callee = p?.type === "CallExpression" ? (p.callee as EsNode) : undefined;
      const isPredicateArg =
        callee?.type === "Identifier" &&
        isOwnPredicate(field, callee.name as string, trusted) &&
        (p.arguments as EsNode[]).includes(child);
      const isWrite = p?.type === "AssignmentExpression" && p.operator === "=" && p.left === child;
      if (!isPredicateArg && !isWrite) hit(n);
    }
    if (n.type === "Property" && ancestors.at(-1)?.type === "ObjectPattern") {
      const key = n.key as EsNode;
      const k =
        key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined;
      if (typeof k === "string" && PREDICATE_FOR.has(k)) hit(n);
    }
    if (n.type === "BinaryExpression" && n.operator === "in") {
      const left = n.left as EsNode;
      if (
        left.type === "Literal" &&
        typeof left.value === "string" &&
        PREDICATE_FOR.has(left.value)
      )
        hit(n);
    }
    ancestors.push(n);
    for (const [k, v] of Object.entries(n)) {
      if (k === "parent" || k === "metadata") continue;
      if (Array.isArray(v)) {
        for (const c of v) if (isNode(c)) walk(c);
      } else if (isNode(v)) walk(v);
    }
    ancestors.pop();
  };
  walk(ast);
  return hits;
}

/** The scanned corpus: every source file under `src/` (shared tree, read once per worker). */
const SCANNED = [...SRC_FILES].filter(([file]) => isSourceFile(file));

function scanSrc(): Hit[] {
  return SCANNED.flatMap(([file, source]) =>
    hasExtension(file, [".svelte"]) ? scanSvelte(source, file) : scanTs(source, file),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("reply-field predicates fail closed (#2594)", () => {
  const hits = scanSrc();

  it("every read of a reply-field marker in src/ is a predicate argument or an allowlist row", () => {
    const unlisted = hits.filter(
      (h) => !ALLOWLIST.some((row) => row.file === h.file && h.text.includes(row.snippet)),
    );
    expect(
      unlisted.map((h) => `${h.file}:${h.line}  ${h.text}`),
      "Read `private`, `heldInSolo`, `inProgress` and `superseded` through their predicates in " +
        "src/shared/sanitize.ts (isPrivateReplyMarker, isHeldInSoloMarker, isInProgressMarker, " +
        "isSupersededMarker). A reply or chat row is never sanitized, so `=== true`, `!== true` or " +
        'truthiness misreads a stored "true", 1 or null. If the object is not a reply or chat row ' +
        "(a tool argument, an unrelated result), or the read is otherwise safe, add an ALLOWLIST row saying so.",
    ).toEqual([]);
  });

  it("each allowlist row matches exactly its recorded number of reads", () => {
    const drift = ALLOWLIST.flatMap((row) => {
      const n = hits.filter((h) => h.file === row.file && h.text.includes(row.snippet)).length;
      return n === row.count
        ? []
        : [`${row.file} "${row.snippet}": expected ${row.count}, found ${n}`];
    });
    expect(drift).toEqual([]);
  });

  it("every allowlist row carries a reason", () => {
    expect(ALLOWLIST.filter((r) => r.reason.trim().length < 20)).toEqual([]);
  });

  describe("positive control: the matcher sees every read shape", () => {
    const IMPORT =
      "import { isHeldInSoloMarker, isInProgressMarker, isPrivateReplyMarker, isSupersededMarker } " +
      'from "../shared/sanitize.js";\n';
    const TS_BAD: Record<string, string> = {
      "strict true": "if (r.private === true) x();",
      "strict not-true": "if (r.private !== true) x();",
      "reversed operand": "if (true === r.heldInSolo) x();",
      "loose equality": "if (r.private == true) x();",
      negation: "const v = !r.private;",
      "double negation": "const v = !!r.heldInSolo;",
      "truthy if": "if (r.private) x();",
      "logical and": "const v = a && r.private;",
      ternary: "const v = r.heldInSolo ? 1 : 2;",
      "Boolean()": "const v = Boolean(r.private);",
      "nullish default": "const v = r.private ?? false;",
      switch: "switch (r.private) { case true: x(); }",
      "Object.is": "Object.is(r.private, true);",
      "optional chain": "if (r?.private === true) x();",
      "bracket access": 'if (r["private"] === true) x();',
      alias: "const p = r.private; if (p === true) x();",
      "as-cast": "if ((r as { private?: unknown }).private === true) x();",
      "destructured alias": "const { private: p } = r;",
      "destructured shorthand": "const { heldInSolo } = r;",
      "in operator": 'if ("private" in r) x();',
      "filter callback": "rs.filter((r) => !r.private);",
      "wrapped before the predicate": `${IMPORT}isPrivateReplyMarker(String(r.private));`,
      "the other field's predicate": `${IMPORT}isHeldInSoloMarker(r.private);`,
      "predicate called without its import": "isPrivateReplyMarker(r.private);",
      "a same-named local helper":
        "const isPrivateReplyMarker = (v: unknown) => v === true; isPrivateReplyMarker(r.private);",
      "a same-named local function":
        "function isHeldInSoloMarker(v: unknown) { return v === true; }",
      "imported from elsewhere": 'import { isPrivateReplyMarker } from "./mine.js";',
      "imported from a look-alike sanitize module":
        'import { isPrivateReplyMarker } from "./shared/sanitize.js"; isPrivateReplyMarker(r.private);',
      "imported under an alias":
        'import { isPrivateReplyMarker as p } from "../shared/sanitize.js";',
      "destructured predicate name": `${IMPORT}const { isPrivateReplyMarker } = mod;`,
      "parameter shadowing the predicate": `${IMPORT}function f(isPrivateReplyMarker: (v: unknown) => boolean) { return isPrivateReplyMarker(r.private); }`,
      "predicate passed as a value": `${IMPORT}const g = isPrivateReplyMarker;`,
      "template-literal key": "if (r[`private`] === true) x();",
      "assignment destructuring": "let p; ({ private: p } = r);",
      "assignment destructuring, shorthand": "let heldInSolo; ({ heldInSolo } = r);",
      "assignment destructuring, nested": "let p; ({ a: { private: p } } = r);",
      "for-of destructuring": "let p; for ({ private: p } of rs) x(p);",
      "after a URL in a string": 'const u = "http://x"; if (r.private) x();',
      "inProgress strict true": "if (r.inProgress === true) x();",
      "superseded strict not-true": "rs.filter((m) => m.superseded !== true);",
      "inProgress destructured": "const { inProgress } = r;",
      "inProgress through the superseded predicate": `${IMPORT}isSupersededMarker(r.inProgress);`,
      "a same-named local inProgress helper":
        "const isInProgressMarker = (v: unknown) => v === true; isInProgressMarker(r.inProgress);",
      "inProgress predicate imported under an alias":
        'import { isInProgressMarker as ip } from "../shared/sanitize.js";',
    };
    for (const [name, code] of Object.entries(TS_BAD)) {
      it(`TS: ${name}`, () => {
        expect(scanTs(code).length, code).toBeGreaterThan(0);
      });
    }

    const TS_GOOD: Record<string, string> = {
      "predicate argument": `${IMPORT}if (isPrivateReplyMarker(r.private)) x();`,
      "predicate through a cast": `${IMPORT}isPrivateReplyMarker((r as { private?: unknown }).private);`,
      "predicate, optional chain": `${IMPORT}isHeldInSoloMarker(r?.heldInSolo);`,
      "inProgress predicate": `${IMPORT}if (!isInProgressMarker(m.inProgress)) x();`,
      "superseded predicate": `${IMPORT}rs.filter((m) => !isSupersededMarker(m.superseded));`,
      "superseded write": "chatMap.set(k, { ...row, superseded: true });",
      "object literal write": "const v = { ...r, private: true, heldInSolo: true };",
      "object literal assigned": "let v; v = { private: true };",
      "assignment write": "r.private = true;",
      "class modifier": "class A { private x = 1; }",
      "type member": "interface R { private?: boolean; heldInSolo?: boolean }",
      comment: "// r.private === true\n/* if (r.heldInSolo) */",
      "string literal": 'const s = "r.private === true";',
    };
    it("TS: a read inside JSX in a .tsx file", () => {
      expect(
        scanTs("const el = <b>{r.private && 1}</b>;", "src/fixture/fixture.tsx").length,
      ).toBeGreaterThan(0);
    });

    for (const [name, code] of Object.entries(TS_GOOD)) {
      it(`TS: not a read — ${name}`, () => {
        expect(scanTs(code), code).toEqual([]);
      });
    }

    const SVELTE_BAD: Record<string, string> = {
      "script comparison": '<script lang="ts">\nconst v = r.private === true;\n</script>',
      "template if": "{#if reply.private}<b></b>{/if}",
      "class directive": "<b class:x={r.heldInSolo}></b>",
      "attribute expression": '<b hidden={r["private"]}></b>',
      "template optional chain": "{#if r?.heldInSolo}<b></b>{/if}",
      "script destructuring": '<script lang="ts">\nconst { private: p } = r;\n</script>',
      "template predicate without its import": "{#if isHeldInSoloMarker(r.heldInSolo)}<b></b>{/if}",
      "script parameter shadowing the predicate": `<script lang="ts">\n${IMPORT}function f(isPrivateReplyMarker) { return isPrivateReplyMarker(r.private); }\n</script>`,
      "script destructured predicate name":
        '<script lang="ts">\nconst { isHeldInSoloMarker } = mod;\n</script>',
      "template-literal key": "{#if r[`private`]}<b></b>{/if}",
      "script assignment destructuring":
        '<script lang="ts">\nlet p;\n({ private: p } = r);\n</script>',
      "script local helper":
        '<script lang="ts">\nconst isPrivateReplyMarker = (v: unknown) => v === true;\n</script>',
    };
    for (const [name, code] of Object.entries(SVELTE_BAD)) {
      it(`Svelte: ${name}`, () => {
        expect(scanSvelte(code).length, code).toBeGreaterThan(0);
      });
    }

    const SVELTE_IMPORT = `<script lang="ts">\n${IMPORT}</script>\n`;
    const SVELTE_GOOD: Record<string, string> = {
      "predicate in template": `${SVELTE_IMPORT}{#if isHeldInSoloMarker(r.heldInSolo)}<b></b>{/if}`,
      "predicate in script": `<script lang="ts">\n${IMPORT}const v = isPrivateReplyMarker(r.private);\n</script>`,
      "html comment": "<!-- {#if r.private} -->",
      "plain text": "<p>r.private === true</p>",
    };
    for (const [name, code] of Object.entries(SVELTE_GOOD)) {
      it(`Svelte: not a read — ${name}`, () => {
        expect(scanSvelte(code), code).toEqual([]);
      });
    }

    it("reports the line of the read", () => {
      expect(scanTs("const a = 1;\n\nif (r.private) x();")).toEqual([
        { file: FIXTURE_TS, line: 3, text: "if (r.private) x();" },
      ]);
      expect(scanSvelte("<p>a</p>\n{#if r.heldInSolo}<b></b>{/if}")[0]?.line).toBe(2);
    });
  });

  it("scans a non-trivial corpus (guards against a broken file walk)", () => {
    expect(SCANNED.length).toBeGreaterThan(300);
    expect(hits.some((h) => h.file.endsWith(".svelte"))).toBe(true);
  });
});
