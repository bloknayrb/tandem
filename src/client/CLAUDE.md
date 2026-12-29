Loaded when Claude reads or writes a file under `src/client/`. Read it before editing `index.html` too, which does not load it. Cross-cutting rules stay in the root
[CLAUDE.md](../../CLAUDE.md); mechanism and evidence live in [docs/gotchas.md](../../docs/gotchas.md).

## Client / UI

- **ChatPanel + SidePanel are always mounted** (CSS display toggle) so local state survives panel switches.
- **Never write `$state` synchronously from a Tiptap event handler — bridge through `createCoalescingTick`.** A `$state` write inside an active Svelte reaction throws `state_unsafe_mutation` **in production too**; the error message names only `$derived`/`$inspect`, but a plain `{#if}` block triggers it. **`transaction` subscribers are the exposed ones** — the blur transaction carries no doc change while `update` is gated on `docChanged` — and `transaction` also fires on every cursor move, which is why the tick coalesces. Writing state from `update` is the same class with no observed instance; don't migrate handlers onto `transaction`.
- **Tab drag-reorder targets off a frozen geometry snapshot, and its transforms must stay imperative.** Never re-introduce live hit-testing **on the healthy path** — parting a sibling opens a void under the pointer, so the drop silently no-ops. `document.elementFromPoint` survives only behind the single `dragDegraded` flag, and **degraded mode's `$effect`-driven clear is a deliberate carve-out — don't "fix" it.** Parting magnitudes must come from running the real `applyReorder`. Release animations with `cancel()`, never `finish()`.
- **localStorage access needs try-catch** — storage-disabled browsers throw and crash the tutorial component.
- **Two CSS pipelines: `index.html`'s inline `<style>` is emitted verbatim; component and `src/client/**/*.css` go through lightningcss.** In bundled CSS **write the standard property alone** — a hand-written prefixed pair can collapse to the `-webkit-` form and go inert. In `index.html`, hand-write prefixes. `-webkit-line-clamp` is the exception (always required). A cross-file override between the two crosses the seam and is the general hazard.
- **Start-at-login has no `tandem:settings` field; don't add one.** It is the desktop app's state ([src-tauri/CLAUDE.md](../../src-tauri/CLAUDE.md)).
- UI-density and rail invariants are in [docs/gotchas.md](../../docs/gotchas.md#client--ui).
- `buildDecorations()` `console.warn` means an annotation fell back to flat offsets — that is CRDT degradation, not noise.

## Tokens and selectors

- **Critical Rule 7. E2E tests use `data-testid` attributes (kebab-case), and the set is a contract**: sub-PRs may add selectors but must not remove one. Enforced by `tests/design-system-impl/testid-coverage.test.ts`, which snapshots what it scans out of `src/client/` into `__snapshots__/testid-set.snap.txt` — **never rename a selector without regenerating that snapshot.** The list in [docs/design-system-impl/testid-manifest.md](../../docs/design-system-impl/testid-manifest.md) is a *convenience copy* no test reads, so it drifts silently; trust the snapshot.

Full enumeration: [docs/semantic-tokens.md](../../docs/semantic-tokens.md). `check-token-violation.sh` + pre-commit catch raw hex/rgba in `src/client/**` — these five it does **not** catch:

- Families are defined in `index.html` `:root` (light), `[data-theme="dark"]` and `[data-theme="warm"]` (neutral, page, scrollbar and pill-shadow tokens only; the rest inherit light), with density and high-contrast override blocks after them. Use `var(--tandem-*)` or `src/client/utils/colors.ts`. (`rgba(0,0,0,…)` / `rgba(255,255,255,…)` for shadows and overlays are fine.)
- **Dark mode uses hand-coded saturated hex, not `color-mix`.** `color-mix` against the dark neutral produces washed-out surfaces; hand-picked values read as intentionally colored.
- **Theme-picker swatch tokens (`--tandem-swatch-light|dark|warm`) are `:root`-only.** They preview each scheme, so a per-theme override would make them adapt to the theme they are supposed to be showing you.
- **An all-decimal-digit hex outside a color-value position is read as an issue reference, not a color (#1534)** — so `#333` in prose is exempt while `#a3f` in the same spot still reports. The narrowing is position-gated, not value-gated: it never fires where a color can actually appear, and an inconclusive position fails toward reporting.
- Pick the right family: `success`/`warning`/`error`/`info`/`suggestion` (violet, distinct from indigo accent) each expose `-fg-strong`, `-bg` and `-border`, and every family except `suggestion` also exposes `-fg`. Authorship uses `data-tandem-author` attributes, not CSS classes (ADR-026). CSS-facing highlights use `HIGHLIGHT_COLOR_VARS`, not raw `HIGHLIGHT_COLORS`.

## Building the client

- `npm run build` -- typecheck + client build + font-asset check + tsup -> `dist/{server,channel,stdio-bridge,cli,client}/`. The client step is `scripts/build-client.mjs`, **not a bare `vite build`**: it deletes any ambient `VITE_TANDEM_*` so a harness port left exported in your shell cannot bake into the shipped client (which would then be permanently "Disconnected" with no diagnosis). `cargo tauri build` and `npm publish` both route through it.
