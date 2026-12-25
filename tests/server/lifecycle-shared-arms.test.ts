/**
 * A refusal more than one lifecycle result family can answer is declared once
 * (#1687).
 *
 * `annotations/lifecycle.ts` keeps one result union per mutation family, so a
 * `switch` shows exactly the arms that can occur. Before #1687 each family also
 * spelled the shared refusals itself, and the payloads had drifted: `not-pending`
 * carried an `id` in one family and not in two others, `not-found` lacked it in
 * one of four. This test fails when a type there declares a `kind` a second time.
 *
 * It reads `lifecycle.ts` only. A result family declared in another file is not
 * seen here.
 */

import ts from "typescript";
import { describe, expect, it } from "vitest";
import { SRC_FILES } from "../helpers/src-tree.js";

const LIFECYCLE = "src/server/annotations/lifecycle.ts";

/** Every `kind` literal a type in the file declares, one entry per declaration. */
function declaredKinds(src: string): string[] {
  const sf = ts.createSourceFile("probe.ts", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const kinds: string[] = [];
  const literals = (type: ts.TypeNode): void => {
    if (ts.isUnionTypeNode(type)) type.types.forEach(literals);
    else if (ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal)) {
      kinds.push(type.literal.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertySignature(node) && node.name.getText(sf) === "kind" && node.type) {
      literals(node.type);
    }
    ts.forEachChild(node, visit);
  };
  for (const statement of sf.statements) {
    if (!ts.isTypeAliasDeclaration(statement) && !ts.isInterfaceDeclaration(statement)) continue;
    visit(statement);
  }
  return kinds.filter((kind) => kind !== "ok");
}

const repeated = (kinds: string[]): string[] =>
  [...new Set(kinds.filter((kind, i) => kinds.indexOf(kind) !== i))].sort();

describe("lifecycle result families share their refusal arms (#1687)", () => {
  const source = SRC_FILES.get(LIFECYCLE);
  if (source === undefined) throw new Error(`${LIFECYCLE} is not in the src/ sweep`);
  const kinds = declaredKinds(source);

  it("no refusal is declared twice", () => {
    expect(
      repeated(kinds),
      'A result type re-declares a refusal. Name the shared arm under "Shared refusal arms" in ' +
        "lifecycle.ts, or move the arm there if a second family now needs it (#1687).",
    ).toEqual([]);
  });

  it("the scan reaches the shared arms", () => {
    expect(kinds).toEqual(
      expect.arrayContaining([
        "invalid-note",
        "invalid-suggestion-range",
        "not-found",
        "not-owned",
        "not-pending",
      ]),
    );
  });

  it("detector control: a repeat in an alias, an interface or a kind union is reported", () => {
    expect(
      repeated(
        declaredKinds(`
          type A = { kind: "ok" } | { kind: "x"; id: string };
          interface B { kind: "x" }
          type C = { kind: "y" | "z" } | { kind: "ok" };
          type D = { kind: "z" };
        `),
      ),
    ).toEqual(["x", "z"]);
  });
});
