/**
 * The server's .pmd file code (`src/server/file-io/pmd/`, `pmd-*.ts` beside
 * it, `src/shared/pmd/`: everything that reads, saves and lays out a whole
 * section) never spreads an array into a call's arguments, or passes one
 * through `x.apply(_, arr)` or `Reflect.apply`/`construct`: every argument goes on the stack, so an array as long
 * as a file's section (about 120,000 elements on Node 22) throws "Maximum call
 * stack size exceeded". The 1.5.1 hand test found a 300,000-paragraph .pmd
 * that opened but could not be saved or laid out for that reason. Use
 * `pushAll` (`src/server/file-io/pmd/push-all.ts`) or a loop. Array literals
 * (`[...a]`) and object spread iterate without the stack and are allowed.
 * Only those common forms are caught: `f["apply"](t, arr)` and
 * `apply.call(f, t, arr)` are not, and none is in the code. The client's
 * page-edit layout and `mcp/pmd-save-branch.ts` are not scanned; their
 * spreads are over one block's pieces or a few notices.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "../..");
const DIRS = ["src/server/file-io/pmd", "src/shared/pmd"];
const FILES = fs
  .readdirSync(path.join(ROOT, "src/server/file-io"))
  .filter((f) => /^pmd-.*\.ts$/.test(f))
  .map((f) => `src/server/file-io/${f}`);

function sources(): string[] {
  const out = [...FILES];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (rel.endsWith(".ts") && !rel.endsWith(".d.ts")) out.push(rel);
    }
  };
  for (const d of DIRS) walk(d);
  return out;
}

/** Each call that puts an array's elements on the stack, as `file:line: text`. */
function stackSpreads(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const at = (n: ts.Node) =>
    `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${n.getText().slice(0, 80)}`;
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const args = n.arguments ?? [];
      const callee = n.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      const owner =
        ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
          ? callee.expression.text
          : "";
      if (args.some(ts.isSpreadElement)) out.push(at(n));
      // `f.apply(_, arr)`, and `Reflect.apply` / `Reflect.construct`: the same stack.
      else if (
        name === "apply" &&
        owner !== "Reflect" &&
        args[1] &&
        !ts.isArrayLiteralExpression(args[1])
      )
        out.push(at(n));
      else if (owner === "Reflect" && (name === "apply" || name === "construct")) out.push(at(n));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe("no call spreads in the .pmd code", () => {
  it("finds the shapes it refuses", () => {
    const found = stackSpreads(
      "x.ts",
      [
        "out.push(...lines);",
        "Math.min(...xs);",
        "new Set(...xs);",
        "out.push.apply(out, lines);",
        "Reflect.apply(f, null, xs);",
        "Reflect.construct(C, xs);",
        "const ok = [...a, ...b];",
        "const o = { ...a };",
        "f.apply(null, [1, 2]);",
        "out.push(a, b);",
      ].join("\n"),
    );
    expect(found.map((f) => Number(f.split(":")[1]))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("has none under the .pmd directories", () => {
    const files = sources();
    expect(files.length).toBeGreaterThan(20);
    const found = files.flatMap((f) =>
      stackSpreads(f, fs.readFileSync(path.join(ROOT, f), "utf8")),
    );
    expect(found).toEqual([]);
  });
});
