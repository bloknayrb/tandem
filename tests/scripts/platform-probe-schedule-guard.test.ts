import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #2147 — `tests/server/platform.test.ts`'s `FAST` probe schedule gives each
 * attempt 50ms, shorter than an HTTP round trip takes under a loaded vitest
 * pool. A timed-out attempt answers `null`, so a spec that expects a VALUE
 * under FAST fails clean work at pre-push, and one that classifies a RESPONSE as
 * `null` under FAST can pass without reading it.
 *
 * The rule is structural, not a pattern for bad assertions (which an
 * intermediate variable or an alias would sidestep): outside comments, the
 * identifier `FAST` may appear only in its own declaration and inside
 * `expectAbsent`, whose body is one `probeTandemInstance(port, FAST)` asserted
 * `.resolves.toBeNull()`.
 */

const TARGET = path.resolve(__dirname, "../server/platform.test.ts");

function stripComments(source: string): string {
  return (
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      // A line comment, but not the `//` inside a `http://` string.
      .replace(/(^|[^:])\/\/.*$/gm, "$1")
  );
}

/** The `{ ... }` body that starts at the first `{` at or after `from`. */
function braceBody(source: string, from: number): string | null {
  const open = source.indexOf("{", from);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open, i + 1);
  }
  return null;
}

const DECLARATION = /const FAST: ProbeSchedule = \{[^}]*\};/;
const HELPER_HEAD = "async function expectAbsent(";

function fastScheduleViolations(rawSource: string): string[] {
  const source = stripComments(rawSource);
  const violations: string[] = [];

  const decl = source.match(DECLARATION);
  if (!decl) violations.push("no `const FAST: ProbeSchedule` declaration found");

  const headAt = source.indexOf(HELPER_HEAD);
  const body = headAt < 0 ? null : braceBody(source, headAt);
  if (body === null) {
    violations.push("no `expectAbsent` helper found");
  } else {
    const calls = body.match(/probeTandemInstance\(/g) ?? [];
    if (calls.length !== 1 || !/\.resolves\.toBeNull\(\)/.test(body)) {
      violations.push("`expectAbsent` must make one probe and assert `.resolves.toBeNull()`");
    }
    if (/\.(toEqual|toStrictEqual|toMatchObject|toBe|not)\b(?!Null)/.test(body)) {
      violations.push("`expectAbsent` asserts something other than `.resolves.toBeNull()`");
    }
  }

  let rest = source;
  if (decl) rest = rest.replace(decl[0], "");
  if (body !== null) rest = rest.replace(body, "");
  for (const line of rest.split("\n")) {
    if (/\bFAST\b/.test(line)) {
      violations.push(`FAST used outside its declaration and expectAbsent: ${line.trim()}`);
    }
  }
  return violations;
}

const GOOD = `
const FAST: ProbeSchedule = { attempts: 3, timeoutMs: 50, delayMs: 10 };
// FAST in a comment is fine.
async function expectAbsent(port: number): Promise<void> {
  await expect(probeTandemInstance(port, FAST)).resolves.toBeNull();
}
it("x", async () => { await expectAbsent(1); });
`;

describe("platform.test.ts uses the FAST probe schedule only through expectAbsent (#2147)", () => {
  it("platform.test.ts has no violation", () => {
    expect(fastScheduleViolations(readFileSync(TARGET, "utf8"))).toEqual([]);
  });

  it("control: a well-formed fixture passes", () => {
    expect(fastScheduleViolations(GOOD)).toEqual([]);
  });

  it.each([
    [
      "a direct value assertion",
      `await expect(probeTandemInstance(port, FAST)).resolves.toEqual({ pid: 77 });`,
    ],
    [
      "a value assertion through a variable",
      `const r = await probeTandemInstance(port, FAST);\nexpect(r).toEqual({ pid: 77 });`,
    ],
    ["an alias", `const S = FAST;`],
    [
      "a direct null assertion outside the helper",
      `await expect(probeTandemInstance(port, FAST)).resolves.toBeNull();`,
    ],
  ])("negative control: %s outside expectAbsent is reported", (_name, snippet) => {
    expect(fastScheduleViolations(`${GOOD}\n${snippet}\n`)).not.toEqual([]);
  });

  it("negative control: a helper that asserts a value is reported", () => {
    const bad = GOOD.replace(".resolves.toBeNull()", ".resolves.toEqual({ pid: 77 })");
    expect(fastScheduleViolations(bad)).not.toEqual([]);
  });

  it("negative control: a missing declaration or helper is reported, never vacuous", () => {
    expect(fastScheduleViolations("const x = 1;\n")).toHaveLength(2);
  });
});
