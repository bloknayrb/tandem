/**
 * #2772: an error code the server tags a thrown error with, but which has no row
 * in `API_ERRORS` (`mcp/routes/_shared.ts`), answers `500 INTERNAL` and logs a
 * stack: a refusal of a bad file reads as a Tandem crash. `FORMAT_ERROR` shipped
 * that way, as `DOCX_TOO_LARGE` had before it (#1310).
 *
 * So the codes are read from the source, not listed here. A code is found when
 * a string literal reaches an error's `code` in one of these shapes:
 *  - `Object.assign(new Error(…), { code: "X" })`, `as const` or not;
 *  - a field on a class that extends an Error: `readonly code = "X"`;
 *  - an argument to a constructor or function that passes a `code` parameter on,
 *    as `new PmdSaveRefusal(…, "X")` or `refusal(…, "X")` do.
 *
 * Limits: a code built at run time, or assigned to `err.code` afterwards, is
 * not seen, and nor is one that Node itself sets (`ENOENT`). It reads only the
 * directories below, whose errors can reach `sendApiError`.
 */
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  API_ERROR_CODES,
  errorCodeToHttpStatus,
  errorCodeToLabel,
  GENERIC_ERROR_MESSAGE,
} from "../../../src/server/mcp/routes/_shared.js";
import { SRC_FILES } from "../../helpers/src-tree.js";

const SCANNED = [
  "src/server/annotations/",
  "src/server/documents/",
  "src/server/file-io/",
  "src/server/inbox/",
  "src/server/mcp/",
  "src/server/session/",
];

/** Codes that need no row, each with why it never reaches `sendApiError`. */
const NO_ROW_NEEDED: Record<string, string> = {
  OPEN_TARGET_CHANGED: "thrown only for a Claude open; tandem_open answers it",
  PMD_DISK_INVALID: "saveDocumentToDisk catches it and returns a failed save",
  PMD_SAVE_REFUSED: "saveDocumentToDisk catches it and returns a failed save",
  SEARCH_BUSY: "tandem_search answers it; no /api route searches",
  ALREADY_OPEN: "mcp/pmd-copy.ts catches it and answers that the copy did not open",
  SESSION_LEFT: "mcp/pmd-copy.ts catches it and answers that the copy did not open",
  NOT_THE_COPY: "mcp/pmd-copy.ts catches it and answers that the copy did not open",
  ENOTREG: "routes/pmd-view.ts catches it in the handler that throws it",
};

const CODE = /^[A-Z][A-Z0-9_]{3,}$/;

function literalCode(node: ts.Expression | undefined): string | undefined {
  let inner = node;
  while (inner && (ts.isAsExpression(inner) || ts.isParenthesizedExpression(inner))) {
    inner = inner.expression;
  }
  return inner && ts.isStringLiteral(inner) && CODE.test(inner.text) ? inner.text : undefined;
}

const isErrorName = (name: string) => /Error$/.test(name);

function parse(rel: string, text: string): ts.SourceFile {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
}

/** Every `Object.assign(new SomethingError(…), {…})` object literal under `node`. */
function assignedErrorProps(node: ts.Node, visit: (o: ts.ObjectLiteralExpression) => void): void {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText() === "Object.assign" &&
    node.arguments.length > 1 &&
    ts.isNewExpression(node.arguments[0]) &&
    isErrorName(node.arguments[0].expression.getText())
  ) {
    for (const arg of node.arguments.slice(1)) if (ts.isObjectLiteralExpression(arg)) visit(arg);
  }
  ts.forEachChild(node, (child) => assignedErrorProps(child, visit));
}

/** Name → index of the `code` parameter, for constructors and helpers that pass one on. */
function codeTakers(files: readonly ts.SourceFile[]): Map<string, number> {
  const takers = new Map<string, number>();
  const paramIndex = (params: ts.NodeArray<ts.ParameterDeclaration>) =>
    params.findIndex((p) => p.name.getText() === "code");
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name && extendsError(node)) {
      const ctor = node.members.find(ts.isConstructorDeclaration);
      const at = ctor ? paramIndex(ctor.parameters) : -1;
      if (at >= 0) takers.set(node.name.text, at);
    }
    const fn =
      ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)
        ? node.initializer
        : ts.isFunctionDeclaration(node)
          ? node
          : undefined;
    const name = fn && (node as ts.VariableDeclaration | ts.FunctionDeclaration).name?.getText();
    if (fn?.body && name) {
      const at = paramIndex(fn.parameters);
      let passedOn = false;
      if (at >= 0) {
        assignedErrorProps(fn.body, (props) => {
          passedOn ||= props.properties.some((p) => p.name?.getText() === "code");
        });
      }
      if (passedOn) takers.set(name, at);
    }
    ts.forEachChild(node, visit);
  };
  files.forEach(visit);
  return takers;
}

function extendsError(node: ts.ClassDeclaration): boolean {
  return (node.heritageClauses ?? []).some(
    (h) =>
      h.token === ts.SyntaxKind.ExtendsKeyword &&
      h.types.some((t) => isErrorName(t.expression.getText())),
  );
}

/** Code → the files that tag an error with it. */
function taggedCodes(sources: Iterable<readonly [string, string]>): Map<string, Set<string>> {
  const files = [...sources].map(([rel, text]) => parse(rel, text));
  const takers = codeTakers(files);
  const found = new Map<string, Set<string>>();
  const add = (code: string | undefined, file: ts.SourceFile) => {
    if (!code) return;
    const where = found.get(code) ?? new Set();
    found.set(code, where.add(file.fileName));
  };
  for (const file of files) {
    assignedErrorProps(file, (props) => {
      for (const p of props.properties) {
        if (ts.isPropertyAssignment(p) && p.name.getText() === "code") {
          add(literalCode(p.initializer), file);
        }
      }
    });
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && extendsError(node)) {
        for (const m of node.members) {
          if (ts.isPropertyDeclaration(m) && m.name.getText() === "code") {
            add(literalCode(m.initializer), file);
          }
        }
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const at = takers.get(node.expression.getText());
        if (at !== undefined) add(literalCode(node.arguments?.[at]), file);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return found;
}

const found = taggedCodes(
  [...SRC_FILES].filter(
    ([rel]) => rel.endsWith(".ts") && SCANNED.some((dir) => rel.startsWith(dir)),
  ),
);

describe("every error code the server tags has an answer (#2772)", () => {
  it("has a row, or a written reason it needs none", () => {
    const unanswered = [...found]
      .filter(([code]) => !API_ERROR_CODES.includes(code) && !(code in NO_ROW_NEEDED))
      .map(([code, files]) => `${code} (${[...files].join(", ")})`);
    expect(
      unanswered,
      "add a row to API_ERRORS in src/server/mcp/routes/_shared.ts, or say in NO_ROW_NEEDED why " +
        "the code cannot reach sendApiError",
    ).toEqual([]);
  });

  it("sees each shape it claims to, in the real source", () => {
    // `Object.assign`, `as const`, a constructor argument, a helper's argument. A class field is in the sample below.
    for (const code of ["NO_DOCUMENT", "FORMAT_ERROR", "PMD_SAVE_REFUSED"]) {
      expect([...found.keys()], code).toContain(code);
    }
  });

  it("sees each shape it claims to, in a sample", () => {
    const sample = `
      throw Object.assign(new Error("a"), { code: "FROM_ASSIGN" });
      const make = () => Object.assign(new TypeError("b"), { code: "FROM_CONST" as const });
      class FieldError extends Error { readonly code = "FROM_FIELD"; }
      class Refusal extends Error { constructor(m: string, readonly code: string) { super(m); } }
      throw new Refusal("c", "FROM_CONSTRUCTOR");
      const refusal = (why: string, code: string) => Object.assign(new Error(why), { code });
      throw refusal("d", "FROM_HELPER");
      return { ok: false, code: "NOT_AN_ERROR" };
    `;
    expect([...taggedCodes([["sample.ts", sample]]).keys()].sort()).toEqual([
      "FROM_ASSIGN",
      "FROM_CONST",
      "FROM_CONSTRUCTOR",
      "FROM_FIELD",
      "FROM_HELPER",
    ]);
  });

  it("has no stale exemption", () => {
    for (const code of Object.keys(NO_ROW_NEEDED)) {
      expect([...found.keys()], `${code} is no longer tagged anywhere`).toContain(code);
      expect(API_ERROR_CODES, `${code} has a row, so drop its exemption`).not.toContain(code);
    }
  });
});

describe("FORMAT_ERROR (#2772)", () => {
  it("is a 400 with its own label and a path-free message", () => {
    expect(errorCodeToHttpStatus("FORMAT_ERROR")).toBe(400);
    expect(errorCodeToLabel("FORMAT_ERROR")).toBe("FORMAT_ERROR");
    expect(GENERIC_ERROR_MESSAGE.FORMAT_ERROR).toBeDefined();
  });
});

describe("the lookup", () => {
  it("treats an inherited property name as an unknown code", () => {
    expect(errorCodeToHttpStatus("constructor")).toBe(500);
    expect(errorCodeToLabel("constructor")).toBe("INTERNAL");
  });
});
