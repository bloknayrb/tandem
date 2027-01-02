import type { BigIntStats } from "node:fs";

/** The device by its low half: Windows can answer two calls with a short and a long serial. */
export const deviceOf = (s: BigIntStats): bigint => BigInt.asUintN(32, s.dev);

/**
 * Whether two stats are of one file or folder. Some network drives number
 * everything 0, so for folders ask about that first.
 */
export const isSameFile = (a: BigIntStats, b: BigIntStats): boolean =>
  a.ino === b.ino && deviceOf(a) === deviceOf(b);
