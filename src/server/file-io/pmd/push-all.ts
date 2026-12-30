/**
 * `out.push(...items)` without the spread: a call's spread arguments all go
 * on the stack, so one over a file-sized array (a section's lines) throws
 * "Maximum call stack size exceeded" past about 120,000 elements on Node 22.
 * `tests/server/pmd/no-spread-calls.test.ts` refuses a call spread under the
 * .pmd code.
 */
export function pushAll<T>(out: T[], items: readonly T[]): void {
  for (const item of items) out.push(item);
}
