/** A reactive stand-in for `createCwdDrift`'s answer (`cwd-drift-nudge.svelte.test.ts`).
 *  Its own `.svelte.ts` file because a `vi.mock` factory cannot hold a rune. */
export function makeDriftStandIn(): { readonly drift: unknown; set: (d: unknown) => void } {
  let drift = $state<unknown>(null);
  return {
    get drift() {
      return drift;
    },
    set: (d) => {
      drift = d;
    },
  };
}
