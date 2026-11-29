Loaded when Claude reads or writes a file under `src/client/`; it holds rules that apply only there.

Each rule here can only be broken through a file in this directory (ADR-058's placement rule).
Cross-cutting client rules (localStorage, the CSS pipelines, semantic tokens, `data-testid`) stay in
the root [CLAUDE.md](../../CLAUDE.md); mechanism and evidence live in
[docs/gotchas.md](../../docs/gotchas.md#client--ui).

## Client / UI

- **ChatPanel + SidePanel are always mounted** (CSS display toggle) so local state survives panel switches.
- **Never write `$state` synchronously from a Tiptap event handler — bridge through `createCoalescingTick`.** A `$state` write inside an active Svelte reaction throws `state_unsafe_mutation` **in production too**; the error message names only `$derived`/`$inspect`, but a plain `{#if}` block triggers it. **`transaction` subscribers are the exposed ones** — the blur transaction carries no doc change while `update` is gated on `docChanged` — and `transaction` also fires on every cursor move, which is why the tick coalesces. Writing state from `update` is the same class with no observed instance; don't migrate handlers onto `transaction`.
- **Tab drag-reorder targets off a frozen geometry snapshot, and its transforms must stay imperative.** Never re-introduce live hit-testing **on the healthy path** — parting a sibling opens a void under the pointer, so the drop silently no-ops. `document.elementFromPoint` survives only behind the single `dragDegraded` flag, and **degraded mode's `$effect`-driven clear is a deliberate carve-out — don't "fix" it.** Parting magnitudes must come from running the real `applyReorder`. Release animations with `cancel()`, never `finish()`.
