---
tags: [audience/contributor, topic/design-system]
aliases: [Token audit, Protected tokens]
---

# Token Audit — design-system-impl umbrella branch

[Home](../README.md) › [Contributing](../maps/contributing.md)

> **Status: mixed.** The bundle-vs-production reconciliation below is a
> historical record of the 2026-05-21 audit. Still live: the protected-token
> list (enforced by `tests/design-system-impl/token-protection.test.ts`) and the
> dated re-audit sections at the end, which record later value changes. The
> table rows give today's production values where a later change is recorded
> (re-checked 2026-10-20); `index.html` is the authority.
>
> **Phase 0c deliverable.** Produced 2026-05-21 as part of the `feat/design-system-impl` umbrella branch. Reconciles the bundle's `colors_and_type.css` (398 lines) against production's `index.html` `:root` + `[data-theme="dark"]` + `[data-theme="warm"]` blocks. Resolution per **Conflict #6 / Option A** from the umbrella plan: *Production tokens win for shipped colors; bundle adds NEW tokens only.*

## Sources

- **Production:** [`index.html`](../../index.html), the `:root`, `[data-theme="dark"]` and `[data-theme="warm"]` blocks (cited by selector, not line, because the lines move). Hand-tuned across PRs #556 (WCAG AA audit), #621 (dark-bg fix), #776 (calm-v7 dark canon).
- **Bundle:** Claude Design project `Tandem Design System` (UUID `019e2685-a2d8-7b24-8d55-864b738f47be`), file `colors_and_type.css`. Originally generated 2026-05-21 10:30 during the React → Svelte 5 port, from the superseded project `Tandem Design System (1)` (`2a0312b0-b34a-40e8-b9c8-306987dce4e2`). Any bundle line number downstream refers to that 2026-05-21 export, not to the current project ([#1712](https://github.com/bloknayrb/tandem/issues/1712)).

## Resolution categories

| Category | Meaning |
|---|---|
| **PROD WINS** | Production value stays; bundle value rejected. Reason given. |
| **SAME ✓** | Identical in both; no action. |
| **ADOPT** | Bundle introduces a NEW token that doesn't conflict; add to production index.html during the listed Phase. |
| **PROTECTED** | Token must not change without an explicit per-token re-audit committed alongside the change. Listed in Phase 0c protected-tokens block below. |
| **DEFER** | Decision held pending a specific Phase. Re-evaluate then. |

## Protected tokens (cannot change in this umbrella branch)

Per the umbrella plan's Phase 0c, these tokens are load-bearing for shipped behavior (authorship decorations, audience-first model, WCAG audit) and any change requires a separate per-token re-audit committed in the same PR as the change. A vitest snapshot gate (see [token-protection.test.ts](../../tests/design-system-impl/token-protection.test.ts)) enforces this at CI time.

- `--tandem-author-user`
- `--tandem-author-claude`
- `--tandem-author-claude-fg`
- `--tandem-claude-focus-bg`
- `--tandem-claude-focus-border`
- `--tandem-suggestion`
- `--tandem-suggestion-fg-strong`
- `--tandem-suggestion-bg`
- `--tandem-suggestion-border`
- `--tandem-fg-subtle` (light + dark — both backed off after the #556 audit; light was oklch 0.54 and is now 0.455 after the 2026-08-05 AA re-audit below, dark is oklch 0.70)
- `--tandem-fg-muted` (light + dark — symmetric WCAG-AA pair with `-subtle`)

## Light mode

| Token | Production | Bundle | Resolution |
|---|---|---|---|
| `--tandem-bg` | `oklch(0.985 0.004 80)` | same | **SAME ✓** |
| `--tandem-surface` | `oklch(1 0 0)` | same | **SAME ✓** |
| `--tandem-surface-muted` | `oklch(0.975 0.005 80)` | same | **SAME ✓** |
| `--tandem-surface-sunk` | `oklch(0.96 0.006 80)` | same | **SAME ✓** |
| `--tandem-fg` | `oklch(0.22 0.012 280)` | same | **SAME ✓** |
| `--tandem-fg-muted` | `oklch(0.42 0.008 280)` | `oklch(0.48 0.008 280)` | **PROD WINS** (PROTECTED) — was SAME at 0.48 until the 2026-08-05 AA re-audit below |
| `--tandem-fg-subtle` | `oklch(0.455 0.008 280)` | `oklch(0.54 0.008 280)` | **PROD WINS** (PROTECTED) — was SAME at 0.54 (backed off from 0.44 per #556) until the 2026-08-05 re-audit |
| `--tandem-fg-faint` | `oklch(0.50 0.005 280)` | `oklch(0.64 0.005 280)` | **PROD WINS** — was SAME at 0.64 until the 2026-08-05 re-audit |
| `--tandem-border` | `oklch(0.92 0.005 280)` | same | **SAME ✓** |
| `--tandem-border-strong` | `oklch(0.86 0.006 280)` | same | **SAME ✓** |
| `--tandem-accent-h` | `275deg` | same | **SAME ✓** |
| `--tandem-accent` | `oklch(0.52 0.16 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-accent-fg` | `oklch(0.99 0.005 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-accent-bg` | `oklch(0.95 0.03 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-accent-fg-strong` | `oklch(0.42 0.18 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-accent-border` | `oklch(0.84 0.10 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-author-user` | `oklch(0.55 0.14 245)` | same | **SAME ✓** (PROTECTED) |
| `--tandem-author-claude` | `#d97757` | same | **SAME ✓** (PROTECTED) |
| `--tandem-author-claude-fg` | `oklch(0.24 0.03 55)` | same | **SAME ✓** (PROTECTED) |
| `--tandem-claude-focus-bg` | `color-mix(in srgb, var(--tandem-author-claude) 10%, transparent)` | same | **SAME ✓** (PROTECTED) |
| `--tandem-claude-focus-border` | `color-mix(in srgb, var(--tandem-author-claude) 40%, transparent)` | same | **SAME ✓** (PROTECTED) |
| `--tandem-success` | `oklch(0.55 0.14 150)` | same | **SAME ✓** |
| `--tandem-success-fg` | `#ffffff` | same | **SAME ✓** |
| `--tandem-success-fg-strong` | `#166534` | same | **SAME ✓** |
| `--tandem-success-bg` | `color-mix(in srgb, var(--tandem-success) 10%, var(--tandem-surface))` | same | **SAME ✓** |
| `--tandem-success-border` | `color-mix(in srgb, var(--tandem-success) 40%, var(--tandem-border))` | same | **SAME ✓** |
| `--tandem-warning` | `oklch(0.62 0.16 65)` | same | **SAME ✓** |
| `--tandem-warning-fg` | `#0f172a` | `#ffffff` | **PROD WINS** — white on amber was 3.76:1; changed for AA in the 2026-08-05 a11y gate (see "Later AA fixes" below) |
| `--tandem-warning-fg-strong` | `#92400e` | same | **SAME ✓** |
| `--tandem-warning-bg` | color-mix derived | same | **SAME ✓** |
| `--tandem-warning-border` | color-mix derived | same | **SAME ✓** |
| `--tandem-error` | `oklch(0.55 0.18 25)` | same | **SAME ✓** |
| `--tandem-error-fg` | `#ffffff` | same | **SAME ✓** |
| `--tandem-error-fg-strong` | `#991b1b` | same | **SAME ✓** |
| `--tandem-error-bg` / `-border` | color-mix derived | same | **SAME ✓** |
| `--tandem-info` | `oklch(0.55 0.2 258)` | `oklch(0.58 0.2 258)` | **PROD WINS** — 0.58 left white `info-fg` at 4.41:1; changed for AA in the 2026-08-05 a11y gate (see "Later AA fixes" below) |
| `--tandem-info-fg` | `#ffffff` | same | **SAME ✓** |
| `--tandem-info-fg-strong` | `oklch(0.38 0.16 258)` | same | **SAME ✓** |
| `--tandem-info-bg` / `-border` | color-mix derived | same | **SAME ✓** |
| `--tandem-suggestion` | `oklch(0.52 0.18 305)` | same | **SAME ✓** (PROTECTED) |
| `--tandem-suggestion-fg-strong` | `#5b21b6` | same | **SAME ✓** (PROTECTED) |
| `--tandem-suggestion-bg` | color-mix derived | same | **SAME ✓** (PROTECTED) |
| `--tandem-suggestion-border` | color-mix derived | same | **SAME ✓** (PROTECTED) |
| `--tandem-highlight-yellow/green/blue/pink` | `rgba(..., 0.30)` | same | **SAME ✓** |
| `--tandem-editor-font-family` | `var(--tandem-font-sans)` | `var(--tandem-font-serif)` | **PROD WINS** — per 2026-05-20 commit ("changed default serif→sans"); bundle's serif default is a regression. The bundle's separate serif `--tandem-h1-font` / `--tandem-h2-font` roles (see ADOPT below) are no longer used by editor headings, which still read the other h1/h2 roles (size, weight, leading, tracking); only the `.tandem-h1` / `.tandem-h2` utility classes in `index.html` read the `-font` roles, and nothing applies those yet; since 2026-11-20 document headings follow this token too, so the whole document uses the font the user picked. |
| `--tandem-editor-font-size` | `17px` | `17px` | **SAME ✓** |
| `--tandem-page-bg` | `#e8e8e8` | (missing) | **RETIRED 2027-01-01** — the gray backing behind a `.pmd` sheet was removed (PR 2999); the sheet sits on `--tandem-bg` |
| `--tandem-page-paper` | `#ffffff` | (missing) | **PROD WINS** |
| `--tandem-page-shadow` | `0 2px 8px rgba(0,0,0,0.15)` | (missing) | **PROD WINS** |
| `--tandem-r-circle` | `50%` | (missing) | **PROD WINS** — bundle gap; consumers exist |
| `--tandem-scrollbar-track` | `oklch(0.96 0.006 80)` | (different recipe — scrollbars hidden) | **PROD WINS** — bundle hides scrollbars system-wide ("fade-mask instead"); production uses themed scrollbars. Deliberate divergence; revisit in v1.1+ if the fade-mask recipe wins. |
| `--tandem-scrollbar-thumb` | `oklch(0.82 0.005 280)` | (different recipe) | **PROD WINS** |
| `--tandem-rail-shadow-left` | directional | (missing) | **PROD WINS** — Wave 6 rail behavior |
| `--tandem-rail-shadow-right` | directional | (missing) | **PROD WINS** |
| `--tandem-status-clearance-total` | `calc(...)` | (missing) | **PROD WINS** — Wave 6 PanelSlot dep |
| `--tandem-selection-blurred-bg` | `color-mix(in srgb, var(--tandem-accent) 22%, transparent)` | same | **SAME ✓** |

## Dark mode

| Token | Production | Bundle | Resolution |
|---|---|---|---|
| `--tandem-bg` | `oklch(0.22 0.012 280)` | `oklch(0.18 0.012 270)` | **PROD WINS** — calm-v7 canon hue 280° (#776), bundle hue 270° is pre-v7 |
| `--tandem-surface` | `oklch(0.27 0.012 280)` | `oklch(0.22 0.012 270)` | **PROD WINS** |
| `--tandem-surface-muted` | `oklch(0.25 0.012 280)` | `oklch(0.20 0.012 270)` | **PROD WINS** |
| `--tandem-surface-sunk` | `oklch(0.20 0.012 280)` | `oklch(0.16 0.012 270)` | **PROD WINS** |
| `--tandem-fg` | `oklch(0.94 0.006 280)` | `oklch(0.94 0.005 80)` | **PROD WINS** — hue 280° matches dark canvas hue (warm 80° clashes) |
| `--tandem-fg-muted` | `oklch(0.74 0.008 280)` | `oklch(0.72 0.008 80)` | **PROD WINS** (PROTECTED) |
| `--tandem-fg-subtle` | `oklch(0.70 0.008 280)` | `oklch(0.70 0.008 80)` | **PROD WINS** (PROTECTED, lightness same but hue differs) |
| `--tandem-fg-faint` | `oklch(0.68 0.008 280)` | `oklch(0.58 0.010 270)` | **PROD WINS** — raised from 0.58 by the 2026-08-05 re-audit and its follow-up (see below) |
| `--tandem-border` | `oklch(0.34 0.010 280)` | `oklch(0.30 0.012 270)` | **PROD WINS** |
| `--tandem-border-strong` | `oklch(0.42 0.012 280)` | `oklch(0.38 0.014 270)` | **PROD WINS** |
| `--tandem-accent` | `oklch(0.72 0.14 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-accent-fg` | `oklch(0.15 0.01 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-accent-bg` | `oklch(0.30 0.05 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-accent-fg-strong` | `oklch(0.85 0.14 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-accent-border` | `oklch(0.45 0.14 var(--tandem-accent-h))` | same | **SAME ✓** |
| `--tandem-author-user` | `oklch(0.72 0.13 245)` | same | **SAME ✓** (PROTECTED) |
| `--tandem-author-claude` | `#e89a78` | same | **SAME ✓** (PROTECTED) |
| `--tandem-claude-focus-bg` / `-border` | color-mix derived | same | **SAME ✓** (PROTECTED) |
| `--tandem-success` | `#22c55e` | same | **SAME ✓** |
| `--tandem-success-fg` | `#0f172a` | same | **SAME ✓** |
| `--tandem-success-fg-strong` | `#bbf7d0` | same | **SAME ✓** |
| `--tandem-success-bg` | `#052e16` | same | **SAME ✓** |
| `--tandem-success-border` | `#14532d` | same | **SAME ✓** |
| `--tandem-warning` | `#fbbf24` | same | **SAME ✓** |
| `--tandem-warning-fg` | `#0f172a` | same | **SAME ✓** |
| `--tandem-warning-fg-strong` | `#fde68a` | same | **SAME ✓** |
| `--tandem-warning-bg` | `#451a03` | same | **SAME ✓** |
| `--tandem-warning-border` | `#78350f` | same | **SAME ✓** |
| `--tandem-error` | `#ef4444` | same | **SAME ✓** |
| `--tandem-error-fg` | `#0f172a` | same | **SAME ✓** |
| `--tandem-error-fg-strong` | `#fca5a5` | same | **SAME ✓** |
| `--tandem-error-bg` | `#450a0a` | same | **SAME ✓** |
| `--tandem-error-border` | `#7f1d1d` | same | **SAME ✓** |
| `--tandem-info` | `#3b82f6` | same | **SAME ✓** |
| `--tandem-info-fg` | `#0f172a` | same | **SAME ✓** |
| `--tandem-info-fg-strong` | `#bfdbfe` | same | **SAME ✓** |
| `--tandem-info-bg` | `#0c4a6e` | same | **SAME ✓** |
| `--tandem-info-border` | `#0369a1` | same | **SAME ✓** |
| `--tandem-suggestion` | `#a78bfa` | same | **SAME ✓** (PROTECTED) |
| `--tandem-suggestion-fg-strong` | `#ddd6fe` | same | **SAME ✓** (PROTECTED) |
| `--tandem-suggestion-bg` | `#2e1065` | same | **SAME ✓** (PROTECTED) |
| `--tandem-suggestion-border` | `#4c1d95` | same | **SAME ✓** (PROTECTED) |
| `--tandem-highlight-yellow/green/blue/pink` | `rgba(..., 0.38)` | same | **SAME ✓** |
| `--tandem-selection-blurred-bg` | `color-mix(in srgb, var(--tandem-accent) 32%, transparent)` | same | **SAME ✓** |

## Warm theme

Both production and bundle define `[data-theme="warm"]` with the same OKLCH values (`--tandem-bg: oklch(0.945 0.012 70)`, `--tandem-surface: oklch(0.975 0.005 75)`, etc.). All **SAME ✓**.

The bundle's pill-shadow `--c7-pill-shadow` for warm is identical to production. **SAME ✓**.

## NEW tokens to adopt

These tokens exist in the bundle but not production. They're additive (no conflict with existing values) and improve semantic naming. **Adoption is per-Phase**: a token enters production only when the first sub-PR that consumes it lands. The `index.html` token block is the canonical home for adopted tokens.

### Semantic type roles

The bundle defines `--tandem-h1-font` / `--tandem-h1-size` / `--tandem-h1-weight` / `--tandem-h1-leading` / `--tandem-h1-tracking` (and mirrors for h2, body, ui, code). When this audit was written production used raw `font-size`/`font-family` declarations inline at consumer sites; adopting these named roles centralises the type scale.

**Adoption status (re-checked 2026-11-20).** The h1 and h2 roles are **adopted**:
`index.html` `:root` defines them and `src/client/editor/editor.css` consumes
the size, weight, leading and tracking roles for editor headings. The `-font`
roles are NOT used there: since 2026-11-20 (Bryan's request) document headings
take `--tandem-editor-font-family`, so a Sans choice no longer leaves H1/H2
serif. `--tandem-h1-font` / `--tandem-h2-font` remain defined and are read only
by the `.tandem-h1` / `.tandem-h2` utility classes, which nothing applies yet. The body and ui roles are defined in `index.html`
too (body on the sans stack, not the bundle's serif, per the PROD WINS editor-font
row above; `--tandem-ui-leading` has a consumer in `ChatPanel.svelte`). The code
role is not defined.

| Token | Bundle value | Adoption sub-PR |
|---|---|---|
| `--tandem-h1-font` | `var(--tandem-font-serif)` | Phase 1.3 Editor; dropped from editor headings 2026-11-20 |
| `--tandem-h1-size` | `calc(var(--tandem-text-lg) * 2 * var(--tandem-text-scale, 1))` (~34px) | Phase 1.3 |
| `--tandem-h1-weight` | `600` | Phase 1.3 |
| `--tandem-h1-leading` | `1.15` | Phase 1.3 |
| `--tandem-h1-tracking` | `-0.02em` | Phase 1.3 |
| `--tandem-h2-font` | `var(--tandem-font-serif)` | Phase 1.3; dropped from editor headings 2026-11-20 |
| `--tandem-h2-size` | `calc(var(--tandem-text-lg) * 1.4 * var(--tandem-text-scale, 1))` (~24px) | Phase 1.3 |
| `--tandem-h2-weight` / `-leading` / `-tracking` | (per bundle) | Phase 1.3 |
| `--tandem-body-font` / `-size` / `-leading` | `var(--tandem-font-serif)` / 17px / 1.65 | Phase 1.3 |
| `--tandem-ui-font` / `-size` / `-leading` | `var(--tandem-font-sans)` / 13px / 1.4 | Phase 1.1–1.10 (any chrome sub-PR) |
| `--tandem-code-font` / `-size` | `var(--tandem-font-mono)` / 12px | Phase 1.x as needed |

### Utility classes (port into `index.html` style block)

| Class | Purpose | Adoption sub-PR |
|---|---|---|
| `.tandem-h1` | Heading 1 helper | Phase 1.3 Editor |
| `.tandem-h2` | Heading 2 helper | Phase 1.3 |
| `.tandem-body` | Body prose | Phase 1.3 |
| `.tandem-ui` | UI chrome label | Phase 1.x |
| `.tandem-mono` | Code/timestamps | Phase 1.x |
| `.tandem-label` | Uppercase mono label | Phase 1.x |
| `.tandem-fade-y` | Vertical scroll-fade mask | Phase 1.4 SideRail |
| `.tandem-fade-x` | Horizontal scroll-fade mask | Phase 1.4 |
| `--tandem-fade-dist` | Distance for `.tandem-fade-*` (16px) | ADOPT alongside above |

These do not exist in production today. Adding them is additive.

## DEFER decisions

| Token | Bundle stance | Deferred to |
|---|---|---|
| `--tandem-font-sans-editor` | Bundle splits chrome (Inter) vs editor body (SN Pro). Production's recent 2026-05-20 commit explicitly moved editor to sans-serif (SN Pro). Bundle's value `"SN Pro", "Nunito", ...` is compatible with production's current default; bundle's `--tandem-font-sans: "Inter", ...` is NOT compatible (Inter ≠ SN Pro chrome). Decision: keep production's `--tandem-font-sans` (SN Pro primary) and DO NOT add `-sans-editor` yet. | Phase 1.3 Editor sub-PR (revisit if the chrome/editor font split has visible value) |
| Bundle's scrollbar-hidden recipe | Bundle hides scrollbars and uses `.tandem-fade-*` instead. Production uses themed scrollbars. | v1.1+ — adopt fade-mask alongside scrollbars rather than as a replacement |

## Enforcement

Two gates protect this audit's decisions across the 46+ sub-PRs in the umbrella branch:

1. **Existing semantic-tokens lint** (`scripts/check-semantic-tokens.ts`): runs at pre-commit through the `lint-staged` block in `package.json` (and by hand as `npm run check:tokens`); no CI workflow runs it — see `conflicts-resolved.md`. It blocks raw hex/rgba in `src/client/**/*.{ts,svelte}` outside the approved exemption list (neutral-shadow rgba). Unchanged by this audit; continues to enforce that component code references only `var(--tandem-*)`.
2. **NEW: protected-token snapshot gate** (`tests/design-system-impl/token-protection.test.ts`): a vitest test, so it runs in CI with the rest of the suite, that reads `index.html`, extracts the `:root` and `[data-theme="dark"]` token blocks, and asserts each protected token value matches a snapshot. Changing a protected token requires updating the snapshot in the same PR with an explicit per-token WCAG re-audit committed alongside.

Snapshot update is intentionally noisy: it surfaces every protected-token change for human review during PR review. No "auto-update on `--update-snapshots`" allowance for these tokens.

## Visual comparison artifact

The text-form audit above is paired with a swatch comparison HTML at [`preview/token-comparison.html`](preview/token-comparison.html). It renders the dark-mode bundle vs production values side-by-side so the divergences (hue 270° vs 280°, lightness shift) are visible. Bryan: this can be imported into OpenDesign as a side-by-side reference if you want to compare the two darks more concretely.

## Open items

- **Apply WCAG re-audit if a future PR wants to adopt bundle's hue 270° dark canon.** Production at hue 280° passed the audit; switching hue would need fresh contrast checks against every text-on-surface combination in the dark theme. Not in scope for this umbrella branch.
- **Bundle's `--tandem-font-sans` ("Inter") vs production's ("SN Pro, Inter Tight"):** the bundle treats Inter as primary chrome font; production treats SN Pro as primary. If we want to reconsider, that's a single-purpose PR (chrome font swap with screenshot baselines), not part of this umbrella.

---

## Re-audit 2026-08-05 — de-emphasis ladder retuned for WCAG AA (v1.0 accessibility gate)

Committed alongside a protected-token snapshot update, as the gate above requires.

**Why.** The v1.0 accessibility gate expanded the axe suite from 2 surfaces to 15
and it measured `--tandem-fg-faint` failing AA for text: **2.78:1** light,
**3.20:1** dark, against a 4.5:1 requirement. `EmptyState.svelte` already carried
a comment noting this token was under-contrast, so this was a known-but-unfixed
defect rather than a new discovery.

**The trap.** Darkening `faint` alone produced a **rank inversion**: at
oklch(0.52) it became darker — more prominent — than `--tandem-fg-subtle` at
oklch(0.54), inverting two rungs of a de-emphasis ladder. `AnnotationCardHeader`
renders `muted`, `subtle` and `faint` adjacent in one header row, so the
timestamp (least important) would have out-weighted the author name. axe cannot
see this: it checks each pair against its background, never the tokens against
each other. Caught by adversarial visual review, not by the audit.

**Result (light and warm).** The whole ladder moved so it stays monotonic and
every rung clears AA:

| Token | Was | Now | Worst ratio (now) |
|---|---|---|---|
| `--tandem-fg-muted` | oklch(0.48 0.008 280) | oklch(0.42 0.008 280) | 6.65:1 |
| `--tandem-fg-subtle` | oklch(0.54 0.008 280) | oklch(0.455 0.008 280) | 5.75:1 |
| `--tandem-fg-faint` | oklch(0.64 0.005 280) | oklch(0.50 0.005 280) | 4.73:1 |

Worst case is the minimum across every surface these render text on: `surface`,
`surface-sunk`, `accent-bg`, and the warm theme's own `surface`/`surface-sunk`/`bg`
— warm's `surface-sunk` (oklch 0.920) is the tightest and is what set the floor.
Measured by painting each colour to a canvas and reading the pixel back, so the
values are Chromium's, not a reimplementation of the oklch conversion.

**Dark.** Only `faint` moved, 0.58 → **0.67** (4.58:1 worst, on `accent-bg`).
Dark was already monotonic (muted 0.74 > subtle 0.70 > faint 0.67) and its
`muted`/`subtle` remain at their audited values — the protected snapshot for dark
is unchanged.

*Superseded:* a follow-up raised dark `faint` to **0.68**, because that sweep
missed the authorship-tinted card surfaces, which are the worst surface for
every rung — dark `faint` now measures **4.61:1** worst, on
`--tandem-author-claude-bg`. The token comment in `index.html` records the
reasoning.

**Known limit, recorded rather than papered over.** Dark `faint` does **not**
clear AA against `--tandem-info-bg` (#0c4a6e): **3.16:1**. No consumer pairs
faint text with that background today. Do not introduce one without re-checking;
the token comment in `index.html` says so at the definition site.

**Spacing is deliberately uneven.** A first attempt used 0.44/0.47/0.50 — equal
0.03 steps. Adversarial visual review rejected it: the shipped ladder's steps were
0.06 (muted->subtle) and 0.10 (subtle->faint), so equalising them cut the bottom
step by 70% while the top lost only 50%. That matters because `subtle` and `faint`
render skin-to-skin with no separator in `AnnotationCardHeader` ("Assistant 3m
ago"), and flattening that pair is exactly where a lost tier shows.

`faint` cannot move: 0.50 is the AA floor against warm's `surface-sunk`. So the
range was bought by darkening the top of the ladder instead, giving steps of
0.035 and 0.045 — narrower than shipped, but the same shape. Widening further
would keep darkening `muted`, which has by far the largest fan-out; visual review
found 0.44 already indistinguishable from 0.48 at body sizes, and there is a point
past which "more contrast" becomes "heavier UI".

The honest summary: AA leaves roughly 0.08 of oklch lightness below primary text
on light backgrounds, and three de-emphasis tiers is what fits in it. A future
pass wanting genuinely distinct tiers should reach for fewer tokens or a
non-colour differentiator — not a lighter `faint`, which is what failed AA to
begin with.

---

## Later AA fixes (2026-08-05 a11y gate)

The same v1.0 accessibility gate changed two light-theme status tokens that the
tables above originally recorded as SAME:

- `--tandem-warning-fg` `#ffffff` → `#0f172a`: white on amber measured 3.76:1;
  dark text gives 4.75:1, matching the choice dark mode already made.
- `--tandem-info` `oklch(0.58 0.2 258)` → `oklch(0.55 0.2 258)`: 0.58 left the
  white `--tandem-info-fg` at 4.41:1; 0.55 gives 4.97:1.

Neither is a protected token. Full measurements and the accepted residuals are in
[`docs/a11y-gate-results.md`](../a11y-gate-results.md).

## Related

- [Contributing map → Design system](../maps/contributing.md#design-system): the other live design references.
- [Semantic tokens](../semantic-tokens.md): the family reference for every token named here.
- [Accessibility gate results](../a11y-gate-results.md): the measurements behind the later re-audits.
- [Conflicts resolved](conflicts-resolved.md): the decision to keep production tokens over the bundle's.
- [Derived-surface spec](derived-spec.md): where the audited tokens are composed into surfaces.
