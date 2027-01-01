/**
 * `src/shared/pmd/letters.ts` against the reference implementation, one
 * character at a time. The spec names Unicode 16.0.0 and Node ships whichever
 * Unicode it ships, so a new Node can make this fail: add what the new version
 * made punctuation or symbols to `LATER` there.
 */
import { beforeAll, expect, it } from "vitest";
import { type WasmModule, wasm } from "../../src/server/file-io/pmd/layout-engine.js";
import { engineModule } from "../../src/server/file-io/pmd-pages.js";
import { isIdName } from "../../src/shared/pmd/letters.js";

let engine: WasmModule;
beforeAll(async () => {
  engine = (await engineModule()).module;
});

interface Engine {
  memory: { buffer: ArrayBuffer };
  pmd_input(len: number): number;
  pmd_open(): number;
  pmd_result(): number;
  pmd_result_len(): number;
}

/** Every error of the engine: `PmdLayout` keeps the first hundred. */
function problemsOf(text: string): { line: number; code: string }[] {
  const x = new wasm.Instance(engine, {}).exports as Engine;
  const bytes = new TextEncoder().encode(text);
  // Each call may grow the memory, which gives it another buffer.
  const at = x.pmd_input(bytes.length);
  new Uint8Array(x.memory.buffer, at, bytes.length).set(bytes);
  x.pmd_open();
  const from = x.pmd_result();
  const answer = new Uint8Array(x.memory.buffer, from, x.pmd_result_len());
  return JSON.parse(new TextDecoder().decode(answer)).problems;
}

const START = "%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n";
const hex = (cp: number) => `U+${cp.toString(16).toUpperCase()}`;

/** The characters of `cps` for whose line the engine gives the error `code`. */
function toldOf(cps: number[], line: (c: string) => string, code: string): Set<number> {
  const body = cps.map((cp) => line(String.fromCodePoint(cp))).join("\n");
  const problems = problemsOf(`${START}${body}\n%PMD:end\n`);
  const first = START.split("\n").length;
  return new Set(problems.filter((p) => p.code === code).map((p) => cps[p.line - first]));
}

/** Every character but the line ends and the halves of a pair, in the planes that hold any. */
const CHARACTERS = [0, 1, 2, 3, 14, 15, 16].flatMap((plane) =>
  Array.from({ length: plane > 3 ? 0x800 : 0x10000 }, (_, k) => plane * 0x10000 + k).filter(
    (cp) => cp !== 10 && cp !== 13 && !(cp >= 0xd800 && cp <= 0xdfff),
  ),
);

it("an id holds the characters the engine lets it hold", () => {
  const wrong: string[] = [];
  for (let k = 0; k < CHARACTERS.length; k += 20_000) {
    const cps = CHARACTERS.slice(k, k + 20_000);
    // Two ids are an error of the block, and a block only if the character can be in one.
    const held = toldOf(cps, (c) => `# h {id=q #a${c}a}`, "bad-attribute");
    for (const cp of cps) {
      if (isIdName(`a${String.fromCodePoint(cp)}a`) !== held.has(cp)) wrong.push(hex(cp));
    }
  }
  expect(wrong).toEqual([]);
});
