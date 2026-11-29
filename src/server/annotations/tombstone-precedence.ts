/**
 * Whether a tombstone at `stoneRev` deletes a record at `rowRev`. Strictly
 * greater: on a tie the record is alive, which is how a re-minted record (a
 * replayed tutorial seed) survives an older delete. `loadAndMerge` applies it,
 * and the boot sweep (`cleanupOrphanedAnnotationFiles`) asks the same question
 * to decide whether a tombstone is still in force (#2009), so the two cannot
 * disagree on a tie.
 */
export function tombstoneDeletesRow(stoneRev: number, rowRev: number): boolean {
  return stoneRev > rowRev;
}
