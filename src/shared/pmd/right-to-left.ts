/**
 * Whether the layout engine's `message` for `not-implemented`, its one code
 * for all it can't do yet, is about right-to-left text
 * (`tests/server/pmd-pages-problem.test.ts` pins the wording).
 */
export const isRightToLeft = (message: string): boolean =>
  message.includes("right-to-left text is not implemented");
