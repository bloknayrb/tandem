---
tags: [audience/maintainer, audience/contributor, topic/performance, topic/v1-gates]
aliases: [Performance gate results, Perf gate, Performance gate runs]
---

# Performance gate — recorded runs

[Home](README.md) › [Releases and operations](maps/releases-and-ops.md)

The v1.0 performance gate (see [roadmap-v1.md](roadmap-v1.md) §"Performance gate") is
a measurement, not a boolean, so its output is recorded here rather than inline
in the roadmap the way the security gate's one-line verdict is. Numbers only
mean something compared against other numbers, and that needs a table.

Run it with `npm run perf:gate` (builds first, then measures a production
build). A running Tandem can stay open: since #1492 the perf backend runs on
its own [reserved pair](glossary.md#reserved-harness-ports), `PERF_WS_PORT` 4378 and `PERF_MCP_PORT` 4379
(`scripts/test-ports.ts`), with the preview client on 4318
(`tests/perf/playwright.config.ts`), never the product's 3478/3479. That pair
is reserved, not guarded: whatever else holds 4378/4379 makes the perf server
stop at start and name it.

CI also runs the harness, in the advisory `perf-harness-smoke` job (#1825), but
only as a smoke: with `TANDEM_PERF_SMOKE=1` on a CI runner the four timing
thresholds are not enforced and every number prints as `[SMOKE]`. That job
proves the harness still runs end to end. **Its numbers are not results and
never belong in this file.** Off CI the variable does nothing.

---

## Harness configuration (from run 2 onward)

A number from this gate is only readable against the premises that produced it,
and several of those premises are not defaults. Recorded here so a future
comparison knows what changed:

| Premise | Value | Where it is set |
|---|---|---|
| Margin view | **forced ON** (default is off) | seeded into `tandem:settings` by the spec |
| Hide margins while the side panel is open | **forced OFF** (default is on, which would hide the margins behind the open right rail) | seeded into `tandem:settings` by the spec |
| Right rail tab | **Annotations**, seeded explicitly as `primaryTab` — see below | seeded into `tandem:settings` by the spec |
| Right rail | shipped default, 300px (`PANEL_DEFAULT_WIDTH`) | not overridden |
| Viewport | **1600 × 900** | `use.viewport` in `tests/perf/playwright.config.ts` |
| Annotation load | `DEFAULT_ANNOTATIONS` = **50** pending comments: 49 seeded + 1 measured | `scripts/fixtures/make-perf-doc.mjs`, pinned by `EXPECTED_ANNOTATION_COUNT` in the spec |
| Measured accept surface | the **side-panel rail** button (not the margin bubble) | `tests/perf/performance.spec.ts` |
| Scroll cadence | continuous, **60px per rAF frame**, top to bottom | `measureScroll` |
| App-data | wiped at **server start** | `tests/perf/perf-server.mjs` |
| Spec timeout | 420s | `tests/perf/playwright.config.ts` |

The viewport is pinned because margin mode is width-derived: below
`t1 = 2·272 + railsWidth + 480` (1324px with the default rail) the margins
render `narrow` → `clamped` cards, which have no action row at all. Margin view
is forced on because it is opt-in and off by default — see run 1 for what
happens otherwise.

`primaryTab` is seeded explicitly and is **not** redundant with the shipped
default. A hand-written settings blob does not inherit `DEFAULTS` for the keys
it omits: `loadSettings` clamps it field by field through
`normalizeKnownFields`, and `primaryTab`'s absent-key branch reads a missing
key as `"chat"`, the opposite of `DEFAULTS.primaryTab`. (No user is affected:
`updateSettings` persists the full merged object, and a first run with no blob
at all returns `DEFAULTS` (with `reduceMotion` resolved) without entering the validator. Only a partial blob
like the spec's hits it.) Left unset, the rail opens on Chat, the Annotations panel is
`display: none` — `PanelSlot` toggles with CSS, so its cards stay in the DOM at
zero size — and every rail-scoped measurement below fails against an element
that is present and correct.

Condition 1 (open-to-interactive) is still measured with the margin column
**not** mounted, and cannot be otherwise: margin sides presence-collapse, so
with zero [annotations](glossary.md#annotation) in the freshly-opened document the column is absent from
the DOM regardless of the setting. The spec asserts that rather than assuming
it.

The premise that the margin *is* mounted for conditions 2–3 is asserted as
**attached, with a column at least 240px wide** — deliberately not
`toBeVisible`. The column element is a pure positioning context (`position:
absolute; top: 0`, with every bubble inside it absolutely positioned too), so
it has no in-flow content and its border box measures 243 × 0 even with a full
card stack rendering correctly beside it. Playwright reads an empty bounding
box as hidden, so `toBeVisible` on that element fails identically whether the
margin renders or not — a check that cannot pass is not a premise check. The
width bound is what carries the meaning: 240 is `MARGIN_TRACK_GEOMETRY.full`,
and `narrow` (160) or `stub` (28) would fail it, so the assertion pins the
width ladder at the rung the recorded numbers assume. Painted-ness is asserted
separately, on a margin *bubble*, which is a real 243 × 168 box.

---

## Run 1 — 2026-08-05 — SUPERSEDED: harness defects, numbers not valid

> **Do not read these numbers as current.** Reviewing this PR found four
> defects in the harness that produced them. They are kept because two
> observations survive — #1288 is real, and it happened under conditions worth
> knowing — but every figure below was measured by an instrument that has since
> changed.
>
> 1. **Margin view was off.** The whole annotation load exists to exercise the
>    margin pipeline, and the margin pipeline never mounted: `marginView`
>    defaults to `false` and the spec never turned it on. The 50 comments
>    rendered as side-panel rows only. This invalidates the *attribution* of
>    every number, most sharply the 7851ms time-to-clickable.
> 2. **App-data was wiped too late.** Playwright starts its `webServer`s before
>    it runs `globalSetup`, so the wipe landed under a server that had already
>    restored the previous run's session. A second consecutive run did not start
>    from 50 annotations.
> 3. **The interactivity probe was vacuous.** It typed `"x"` and asserted the
>    editor contained `"x"` — into a fixture containing 418 of them. The
>    assertion passed before the keystroke arrived, so `open-to-interactive`
>    excluded the round-trip it claimed to include.
> 4. **The seed count was unverifiable.** `mcpError` returns `{error: true}`
>    without setting `isError`, and the test client only throws on `isError`, so
>    a failed `tandem_comment` incremented the success counter. The "50/50
>    anchored" row below is not something this run established.

| | |
|---|---|
| Commit | `653367f` + harness fixes (branch `feat/v10-performance-gate`) |
| Machine | Windows 11 Pro 26200, developer workstation |
| Build | production (`vite build` + `tsup`), served via `vite preview` |
| Fixture seed | `20260805` — 22,608 words, ~50.2 pages, 38 sections |
| Annotation load | 50 requested; ≥45 rendered (the render poll's floor). Exact anchored count **unverified** — seeding swallowed MCP error envelopes |
| Margin pipeline | **not mounted** (`marginView` default off) |

**Historical — "reflect after dispatch" here means the accept control's
disappearance, the pre-#1734 definition. See Run 3 for the current one (the
rail card's status span attaching/flipping to `accepted`).**

| Condition | Threshold | Measured | Verdict |
|---|---|---|---|
| open-to-interactive | < 3000ms | **882ms** | PASS |
| annotation create | < 500ms | **159ms** | PASS |
| annotation accept — *reflect after dispatch* | < 500ms | **379ms** | PASS |
| annotation accept — *total, including time-to-clickable* | < 500ms | **8230ms** | **FAIL** |
| worst frame gap during full scroll | < 100ms | **21.8ms** (973 frames) | PASS |

Long tasks ≥50ms during the scroll: **0**. Note that a clean long-task reading
does not by itself clear the frame condition — it cannot see compositor or
raster stalls. The 21.8ms worst rAF gap is what clears it, and that is the
ground-truth signal.

Open-to-interactive was sampled eight times: 563/600/610/823/845/882/957/1064ms
— a range of 563–1064ms, a factor of 1.9. That is a spread, not a stable
figure, and the 882ms in the table is one draw from it. (It was previously
described here as "stable across seven runs" and "representative"; there are
eight values and they are not tightly clustered.) All eight also predate fix 3
above, so none of them include the keystroke round-trip.

### The accept result needs its split read, not its total

The single number 8230ms hides the actual shape, which the harness reports
separately:

```
accept breakdown: click-dispatch 7851ms, post-click settle 379ms
```

The accept *operation* is fast. What takes ~7.9 seconds is the accept button
becoming **actionable** — Playwright waits for an element to be visible,
stable and hit-testable before dispatching, and under a 50-annotation load that
wait runs to nearly eight seconds.

**Read that as: with the margin pipeline NOT mounted.** The button that took
almost eight seconds to become hit-testable was the side-panel rail card, under
50 annotations rendered as list rows. That makes #1288 *more* surprising, not
less — the subsystem everyone would reach for first was not running. Anyone
profiling `resolveCrowding` on the strength of this number is profiling code
that did not execute.

This was verified not to be instrumentation:

- Switching `expect.poll` (which backs off 100/250/500/1000ms) for a
  tight-cadence `toHaveCount` changed the total by ~1% (8018 → 7943ms), so
  polling granularity is not the cause.
- Force-clicking (`click({ force: true })`, which skips the actionability wait)
  dispatches instantly — and the accept then **never takes effect at all**. The
  button is genuinely not hit-testable during that window; the wait is not
  Playwright being conservative.

Filed as an issue. Recorded here as a **FAIL of the gate's intent** even though
the criterion's literal words ("reflects in the editor < 500ms") are satisfied
by the 379ms figure: a control a user cannot click for eight seconds is the
problem the criterion exists to catch, and reading the pass out of the split
would be exactly the "relax the numbers" move the roadmap forbids.

## What this run does NOT establish

The gate's pass conditions are scoped to "the smoke-checklist machines" — §1–§3
of [release-smoke-checklist.md](release-smoke-checklist.md), i.e. **Windows,
macOS and Linux**. This run covers Windows only.

Following the same honesty pattern the install matrix uses for its partial
macOS evidence: this de-risks the Windows row and closes nothing else. macOS
and Linux are **unobserved**. The harness is portable and should run unchanged
on both when hardware exists.

It also does not establish anything about the **shipped engine**. The harness
drives headless Chromium against `vite preview`; the desktop app runs WebView2
(Windows), WKWebView (macOS) and WebKitGTK (Linux). Condition 3 is the
engine-sensitive one precisely because rAF-delta was chosen over `longtask` to
catch compositor and raster cost — the layer where those engines differ most.
So running this harness on a Mac would *not* close the macOS row of the smoke
checklist; it would characterise Chromium on a Mac.

---

## Run 2 — 2026-08-07 — Windows 11 workstation

| | |
|---|---|
| Commit | `13b0300` (master), measured from a worktree |
| Machine | Windows 11 Pro 26200, developer workstation — the same one run 1 used |
| Build | production (`vite build` + `tsup`), served via `vite preview` |
| Fixture seed | `20260805` — 22,608 words, ~50.2 pages, 38 sections |
| Annotation load | 50 pending comments: 49 seeded + 1 measured, all 50 verified anchored |
| Margin pipeline | **mounted** (`marginView` forced on, column asserted ≥240px / `full`) |

Three clean samples. No row is an average; each column is one run.

| Condition | Threshold | A | B | C | Verdict |
|---|---|---|---|---|---|
| open-to-interactive | < 3000ms | 1325ms | 1634ms | 1017ms | PASS |
| annotation create | < 500ms | 145ms | 130ms | 39ms | PASS |
| annotation accept — *click-dispatch* | — | 460ms | 534ms | 485ms | — |
| annotation accept — *post-click settle* | — | 419ms | 147ms | 396ms | — |
| annotation accept — **total** | < 500ms | **879ms** | **681ms** | **881ms** | **FAIL** |
| worst frame gap during full scroll | < 100ms | **2483ms** | **2550ms** | **317ms** | **FAIL** |

Condition 1 and the create half of condition 2 pass with room. The accept half
of condition 2 and condition 3 fail. Read each failure with the section it gets
below — they are unrelated, and only one of them is understood.

### #1288 does not reproduce, and its proposed mechanism is refuted

Run 1 recorded `click-dispatch 7851ms`, and #1288 was filed on that number. On
this harness, on the same workstation, the same measurement is **460–534ms in
every sample taken** — including one at a fifth of the annotation load. Run 1's
instrument no longer exists, and two of its four defects bear directly on this
figure: the margin pipeline never mounted, and the app-data wipe landed under an
already-restored server, so the load the 7851ms was measured against is not a
number anyone knows. Nothing in `src/client/` between the two runs plausibly
moves an eight-second wait. The honest reading is that 8s was an artifact of the
superseded harness, not a regression that has since been fixed.

The issue's suspected area — `marginPressure.resolveCrowding` and the margin
card stack — is refuted twice, on independent evidence:

1. **It does not scale with annotation count.** The issue asked for exactly this
   check. Measured in one browser session so machine state is held constant: at
   5 pending annotations the accept splits `click-dispatch 511ms / settle 394ms`,
   statistically the same as the 49-annotation reading beside it. A cost that is
   flat from 5 to 49 is not the cost of simulating a card stack.
2. **It vanishes under `reduceMotion`, which `resolveCrowding` never reads.**
   Same spec, same load, one settings key changed:

   | | click-dispatch | settle | total |
   |---|---|---|---|
   | shipped default | 460–534ms | 147–419ms | 681–881ms — FAIL |
   | `reduceMotion: true` | **169ms** | **6ms** | **175ms** — PASS |

   The crowding pass has no motion input at all, so a flag that only disables
   transitions cannot change its cost. It changes this one by a factor of four.

   Note the limit of this experiment. `reduceMotion` is a GLOBAL kill switch: it
   zeroes every transition in `cardMotion.ts`, the `cardFlyToMargin` entrance on
   the margin bubble, the annotation ping, and every
   `@media (prefers-reduced-motion)` rule via the `tandem-reduce-motion` body
   class. That makes it conclusive against `resolveCrowding` — which it cannot
   reach — and conclusive that the remaining cost is motion. It does NOT
   apportion that cost among individual transitions. `AnnotationCard`'s
   `lifecycleMotion` prop is the narrower knob and was not used.

### What the accept measurement actually spends (historical — superseded by #1734)

**This whole section analyzes the pre-#1734 "reflected" definition** (the
accept control's disappearance) and the outro/entrance motion that definition
folded into the number. #1734 implemented one of the "three ways out" this
section itself names below — "measure the annotation's status flip rather than
the control's disappearance" — so the analysis here is kept for the record but
no longer describes what the gate measures. See Run 3 for the current
definition and its number.

The button is not blocked, starved, or overlaid. An in-page sampler run across
the click window — rAF gaps, `getBoundingClientRect` per frame,
`elementFromPoint` at the button's centre, mutation counts, long tasks — found
the page essentially at rest: **0 long tasks** and 3 DOM mutations over a 12s
idle window, worst rAF gap 17–33ms, the button's box moving twice by 1px.
Clicking after that idle costs **203ms**, against 460–534ms for the same click
issued immediately after the create. The difference is not contention; it is the
app still finishing its entrance.

Both halves are motion, and the card's own lifecycle transitions
(`src/client/panels/cardMotion.ts`, wired at `SidePanel.svelte`'s
`lifecycleMotion={true}`) are the leading candidate for each. Read the two
bullets below as candidates, not as findings — the durations fit, but only the
click half fits cleanly:

- **`cardEnter` (A4, `ENTER_MS = 260`)** runs on the freshly created card. It
  animates `height: 0 → h` under `overflow: clip`, plus a `translateY`, so for
  260ms the accept control inside it is neither stably positioned nor painted
  where a hit-test would find it. Playwright's actionability wait is measuring
  that entrance. This also explains run 1's `click({ force: true })` probe
  dispatching instantly and the accept then never taking effect: a forced click
  computes its point from a box that is still moving.
- **`cardExit` (A1, `EXIT_MS = 260`)** runs on accept. Motion off drops the
  settle from 147–419ms to **6ms**, so the settle is motion — but the specific
  attribution to `cardExit` is NOT established, and one of the three recorded
  samples contradicts it. The proposed mechanism is that Svelte keeps an
  outroing block's content mounted for the duration, so the accept control —
  whose disappearance is the spec's definition of "reflected" — survives the
  whole outro. That mechanism has a floor of `EXIT_MS = 260ms`, and sample B
  settled in **147ms**. A 260ms outro cannot produce a 147ms settle, so either
  the rail control is leaving before the outro finishes (the margin bubble
  carries no `out:` transition at all and drops its control on the status flip,
  and `toHaveCount` counts both surfaces) or the outro is not what is being
  waited on. Do not build on this bullet: it needs a `lifecycleMotion`-only
  toggle and a DOM-level observation of when each of the two controls actually
  unmounts. The click half is on firmer ground — 460–534ms minus the measured
  ~170–200ms floor lands on `ENTER_MS = 260` — but it is the same class of
  arithmetic-fit argument and deserves the same direct check.

What remains after both is ~170–200ms of fixed cost present even against a fully
settled page: selector resolution, scroll-into-view and actionability
round-trips over CDP. That is the floor this harness can measure, not app cost.

**This is therefore a scoping question, not an optimization target.** The
`reduceMotion` delta puts ~510–710ms of the total in deliberate #798 motion —
that figure comes straight from the measurement and does not depend on which
transitions above turn out to be the ones — and no human experiences it
as an eight-second wait — they experience a card that animates in over a quarter
of a second. There are three ways out and none of them should be chosen by
whoever is holding the profiler: measure the annotation's status flip rather
than the control's disappearance (drops the outro, keeps the intro honest);
state the threshold as covering motion and raise it; or decide the motion on
this path costs more than it is worth. The first two are gate-wording changes
and belong to the roadmap; the third is a design decision.

### Condition 3 fails on Windows and is NOT characterised

> **Resolved by [Run 4](#run-4--2026-12-09--v10-perf-gate-windows-11-pro-26h2-commit-bf28e3ca)
> (2026-12-09, #1333).** On a settled machine at `bf28e3ca`, after the #1323
> scroll-path rewrite, the 2.5s gaps did not reproduce: the worst frame gap was
> 33.3 / 16.8 / 16.8ms with zero long tasks. Under #1333's outcome rule (triage,
> 2026-11-28: idle runs near Linux's ~33ms mean the earlier readings were
> machine contention), the readings below are attributed to contention. They
> stay void as a baseline. The text below is the record of what run 2 measured
> and is left as written.

Worst frame gap during the scripted scroll: **2483 / 2550 / 317ms** across the
three samples, with a further 66.6ms and 250.0ms from two instrumented runs. The
worst long task in each run tracks the worst gap almost exactly (2470 / 2535 /
305ms), so this is main-thread script — not compositor, not raster.

Two things are worth saying and nothing more:

- It is **not stable**. The spread is a factor of 38 across five runs on one
  machine, and the two worst readings came from the two runs that immediately
  followed a build. Machine contention is not ruled out.
- The Linux container verification below measured 33ms on the same code. Either
  the platforms genuinely differ here, or one of the two environments is noise.
- These numbers are already **stale against the scroll path they measure**.
  Master gained ~950 lines of scroll-path code after `13b0300` — the proximity-
  faded scroll pill and its controller (`src/client/editor/scroll-pill*`,
  merged in #1323 on 2026-08-07), plus a wheel-handling fix and keyboard
  scrolling for read-only documents. Condition 3 is "worst frame gap during a
  scripted top-to-bottom scroll". Re-measure on current master BEFORE profiling;
  a mechanism derived from the numbers above would be derived from code that no
  longer runs the scroll.

Nobody should read a cause into these numbers yet. They need their own profile,
on a quiet machine, before an issue describes a mechanism.

### Harness verification — 2026-08-06, Linux container — NOT a recorded run

The fixed harness was exercised end to end on a headless Linux container to
confirm it produces every number rather than dying at a premise check. **These
figures are not run 2 and are not a baseline**: different machine, different
class of machine (a container, not a workstation), so they are comparable to
nothing in this document. They are recorded only because "the harness now runs"
is a claim that should carry its evidence, and because one of them is a FAIL
that a future run on the real hardware should expect to see again.

Two consecutive runs, same build:

| Condition | Threshold | Run A | Run B | Verdict |
|---|---|---|---|---|
| open-to-interactive | < 3000ms | 1147ms | 1027ms | PASS |
| annotation create | < 500ms | 93ms | 142ms | PASS |
| annotation accept (total) | < 500ms | **917ms** | **837ms** | **FAIL** |
| worst frame gap during full scroll | < 100ms | 33.4ms | 33.3ms | PASS |

Accept splits as `click-dispatch 531ms / settle 386ms` (A) and
`463ms / 374ms` (B) — 1324 frames of scroll, 0 long tasks ≥50ms, full 79,297px
travelled in both.

The accept failure is a real measurement, not a harness artifact, and the
thresholds were left alone. Note what has changed since run 1: with the margin
pipeline now actually mounted, time-to-clickable is ~0.5s rather than ~7.9s, so
this is not the same magnitude of defect #1288 recorded — but it is still over
budget, and now both halves of the split contribute. Whether it reproduces on
the Windows workstation is exactly what run 2 has to establish.

## Run 3 — 2026-09-11 — #1734: "reflected" redefined, per #1334's decision

Run 2 (and every discussion since, including the "What the accept measurement
actually spends" section above) measured **`annotation-accept` to the accept
CONTROL disappearing**. #1334 (closed, 2026-08-09) found that number was mostly
the resolved card's own `cardExit` outro (`cardMotion.ts`, `EXIT_MS = 260ms`),
not real accept latency, and decided the wait should re-point at the
annotation's *accepted state* instead — keeping the 500ms budget rather than
raising it. That decision sat unimplemented until #1734: `annotation-accept` on
`origin/master` still waited on the accept button reaching count 0.

**New definition of "reflected": the rail card's `.ach-status` span attaching
with `is-accepted` — a plain conditional render with no transition of its own,
so its attachment tracks the CRDT write landing, not the card's exit motion.**
`tests/perf/performance.spec.ts` implements this now; the accept-button
count-zero check is retained as a separate, non-timed assertion (the control
must still leave the DOM on both the rail and margin surfaces) rather than
being the timing signal.

Same machine and build as runs 1–2 (Windows 11 Pro 26200, developer
workstation), same fixture (seed `20260805`, 50 annotations), margin pipeline
mounted. One clean sample each, same build, old definition then new:

| Definition | Condition | Threshold | Measured | Verdict |
|---|---|---|---|---|
| OLD (button count 0) | annotation-accept | < 500ms | **714ms** | **FAIL** |
| NEW (`.ach-status.is-accepted` attach) | annotation-accept | < 500ms | **311ms** | **PASS** |

The new wait resolved in 311ms — far under the 30s timeout the assertion
carries, so this is a real reading, not a wait that timed out and reported its
own ceiling. The full run also cleared open-to-interactive (655ms) and
annotation-create (268ms) with room, and the scroll condition (16.8ms worst
frame gap, 0 long tasks). No residual over-budget number to file a follow-up
issue for — #1734 closes clean on this run. **This run recorded only the
311ms total, not a click-dispatch/post-click-settle split** (unlike runs 1–2's
table above), so it cannot itself support a claim about residual
click-dispatch motion coupling one way or the other. A split does exist for
the current (#1734) definition, just not from this run: PR #1973's own
"Verification" body records a separate sample — `annotation-accept: 340.0ms`,
breakdown "click-dispatch 335ms, post-click settle 5ms" (~98.5%
click-dispatch) — noted here as corroborating context, not folded into the
table above, and not reproducible from any tracked file (only the PR body has
it).

This document's own historical rows above (`§Harness configuration`-adjacent
table, and "What the accept measurement actually spends") describe the OLD
definition; they are left as the historical record of what run 1/2 actually
measured, not restated. `docs/roadmap-v1.md` §"Performance gate" does not define
"reflected" at all — its pass condition (annotation create/accept reflects in
the editor < 500ms) is definition-agnostic — so there is no old definition
there to leave as a record; it is corrected separately to point here now that
runs 1–3 exist.

## Run 4 — 2026-12-09 — v1.0 perf gate, Windows 11 Pro 26H2, commit `bf28e3ca`

Run by Bryan on real hardware and reported on #1333 (comment of 2026-12-09).
This is not a `perf-harness-smoke` CI result; see the preamble for why those
never belong here.

| | |
|---|---|
| Commit | `bf28e3ca` (master) |
| Machine | Windows 11 Pro 26H2, as reported. Whether it is the workstation of runs 1–3 is not recorded. |
| Build | production, built once with `npx tsx scripts/perf-build.ts` |
| Accept definition | the #1734 one (Run 3): the rail card's `.ach-status` span attaching with `is-accepted` |
| Harness premises | as in [Harness configuration](#harness-configuration-from-run-2-onward); checked against `tests/perf/` at this commit (viewport, annotation load, scroll cadence, spec timeout). The only perf-harness change after Run 3 that this history shows is #2702's CI smoke flag, which does nothing off CI. |

**Method, and how it deviates from `npm run perf:gate`.** `perf:gate` rebuilds
before each measurement, which puts a build immediately before every sample,
the condition run 2 could not rule out. So the build ran once, the machine
settled for 5 minutes, and then
`npx playwright test --config=tests/perf/playwright.config.ts` ran three times
with a 3-minute cooldown between runs.

| Condition | Threshold | A | B | C | Verdict |
|---|---|---|---|---|---|
| open-to-interactive | < 3000ms | 1204ms | 873ms | 978ms | PASS |
| annotation create | < 500ms | 270ms | 248ms | 249ms | PASS |
| annotation accept — *click-dispatch* | — | 391ms | 404ms | 434ms | — |
| annotation accept — *post-click settle* | — | 6ms | 19ms | 5ms | — |
| annotation accept — **total** | < 500ms | 397ms | 423ms | 439ms | PASS |
| worst frame gap during full scroll (1361 frames) | < 100ms | 33.3ms | 16.8ms | 16.8ms | PASS |
| worst long task / count over 50ms | — | 0 / 0 | 0 / 0 | 0 / 0 | — |

**Verdict: PASS 3/3** on this one machine.

- **Condition 3 (#1333).** The 2.5s gaps of run 2 did not reproduce on a
  settled machine, and no long task was recorded in any run. This is the
  re-measurement on current scroll code that run 2's condition-3 section asked
  for, and it closes #1333 under that issue's outcome rule.
- **The first recorded split under the #1734 definition.** Run 3 recorded only
  a total, so this is the first table split for the current definition: nearly
  all of the accept time is click-dispatch, and the settle is 5–19ms.
- **Observation, not a finding:** accept has the thinnest margin of the four
  conditions, 61–103ms under its threshold. Every total passes.
- A fourth run, traced and untimed, also passed (1239 / 143 / 485 / 33.4, in
  the order of the conditions above). It corroborates the three runs and is
  not one of them. The trace file is not in this repository, so nothing here
  is attributed from it.

Like Run 3, this covers one Windows machine. It says nothing about macOS,
Linux or the shipped WebView engines (see "What this run does NOT establish"
above).

## Session-save cost, 2026-12-27 (tech-debt plan step B1)

Not a perf-gate run. Recorded here because this is where measured numbers live. The question, from
[the tech-debt plan](plans/2026-12-27-tech-debt.md): every 60 seconds the server rewrites the
session file of every open document, changed or not. Is that worth fixing?

**Answer: yes for large documents and many tabs, so step B2 (skip unchanged documents) goes
ahead.** The plan's rule was to stop if a pass on a normal set of tabs blocked the event loop for
under 50 ms and wrote under 50 MB an hour. A few small documents pass that rule. One 1 MB
document does not.

### What one pass costs

`npx tsx scripts/measure-session-save.ts`, on master `17fdcf14`, Node 22.24.0, Linux x64 (a cloud
container, Xeon 2.1 GHz). One run, pasted whole. Each row is the median of three passes after one
warm-up. The byte columns repeat from run to run, because the script gives every document the
same Yjs client id (Yjs writes its random id into every item, in 1 to 5 bytes, so a real session
file varies by a few percent around these). Times are from one machine and will differ on others.
The documents are freshly loaded and the script calls `saveSession` alone: a document opened by
the server also carries its document meta and authorship, the real pass also checks the file on
disk, and a long editing history adds its deletions. Read each row as a lower bound.

| Document | Comments | Tabs | One pass | Longest block | Written per pass | Written per idle hour |
|---|---|---|---|---|---|---|
| 10 KB | 0 | 1 | 4.4 ms | 1.2 ms | 0.03 MB | 1.9 MB |
| 10 KB | 0 | 5 | 13.8 ms | 1.5 ms | 0.16 MB | 9.6 MB |
| 10 KB | 0 | 20 | 59.1 ms | 1.7 ms | 0.64 MB | 38.3 MB |
| 10 KB | 200 | 1 | 3.8 ms | 1.5 ms | 0.09 MB | 5.6 MB |
| 10 KB | 200 | 5 | 19.0 ms | 2.4 ms | 0.46 MB | 27.8 MB |
| 10 KB | 200 | 20 | 66.4 ms | 2.5 ms | 1.9 MB | 111.2 MB |
| 1 MB | 0 | 1 | 43.6 ms | 1.8 ms | 3.3 MB | 195.3 MB |
| 1 MB | 0 | 5 | 253.8 ms | 54.5 ms | 16.3 MB | 976.6 MB |
| 1 MB | 0 | 20 | 1185.3 ms | 300.2 ms | 65.1 MB | 3906.3 MB |
| 1 MB | 200 | 1 | 52.2 ms | 2.7 ms | 3.3 MB | 199.0 MB |
| 1 MB | 200 | 5 | 253.4 ms | 53.9 ms | 16.6 MB | 994.8 MB |
| 1 MB | 200 | 20 | 957.6 ms | 72.2 ms | 66.3 MB | 3979.2 MB |
| 10 MB | 0 | 1 | 532.9 ms | 401.3 ms | 33.7 MB | 2019.9 MB |
| 10 MB | 0 | 5 | 6289.2 ms | 520.9 ms | 168.3 MB | 10099.7 MB |
| 10 MB | 200 | 1 | 470.5 ms | 356.0 ms | 33.7 MB | 2023.6 MB |
| 10 MB | 200 | 5 | 6236.3 ms | 501.0 ms | 168.6 MB | 10117.9 MB |

What the table says:

- The session file of a freshly loaded document is about 3.3 times the size of its Markdown (the
  Yjs state, base64 in JSON). 200 comments add about 60 KB.
- Small documents are cheap: five 10 KB tabs write under 10 MB an hour without comments and
  under 28 MB with 200 comments each, and no 10 KB row blocks for more than about 3 ms.
- One 1 MB document left open writes about 195 MB an hour while nothing changes. A 10 MB one
  writes about 2 GB an hour, and its pass blocks the event loop for 0.35 to 0.55 seconds in every
  10 MB row.
- The "longest block" column is the longest pause of the event loop during a pass, whatever
  caused it, so it includes garbage collection and grows with the number of tabs. It moves
  between runs of the same row, and the timer behind it adds up to about 1 ms of its own, which
  is most of the value in the small rows. Read it as an order of magnitude, not as the time of
  one save.

### Does an idle document stay still?

A skip only helps if an idle document really does not change: a same-value `map.set` is a change
too. `npx tsx scripts/perf-build.ts && npx tsx scripts/measure-idle-changes.ts` starts the built
server on the perf harness's ports, opens one file and counts every Y.Doc update a second sync
connection receives for the document room and the control room. Step B2 keys its skip on that
same `update` event of the server's own Y.Doc, so a write that changes nothing and sends nothing
counts for neither.

| Window | Length | Document room updates | Control room updates |
|---|---|---|---|
| watchers only | 180 s | 0 | 0 |
| browser, document open | 180 s | 0 | 0 |
| browser + an MCP session polling `tandem_checkInbox` every 20 s | 180 s | 0 | 0 |

The table is the script's output. "Watchers only" means nothing but the script's own two sync
connections was attached; each window is long enough to hold two of the server's 60-second save
passes. Checks in the same run, so the zeros are not a deaf counter or an
absent client:

- The browser's editor showed the file's text with no dialog over it (the first-run wizard is
  switched off for the run).
- All 8 polls sent in the last window answered without an error, each passing back the cursor
  the one before returned.
- The document watcher held the file's text after it synced, so it watched the right room.
- A one-letter `tandem_edit` was counted as 5 document-room updates (text, authorship, awareness,
  document meta); the run fails unless the text itself is among them.
- Opening a second file was counted as 2 control-room updates.

Ran six times with the same result (twice with the first version of the script, which had none
of these checks), on the 1.3.0 build, headless Chromium, Linux.

### After the skip (plan step B2)

The 60-second pass now leaves a document alone when its session on disk is provably the one last
written for the same state (`src/server/session/save-skip.ts`), and rewrites an unchanged document
on every fifth pass anyway. Same script, same machine, with the test suite running beside it, so
the times are noisier than above; the bytes repeat, as above.

| Document | Tabs | Idle hour before | Idle hour after | A skipped pass |
|---|---|---|---|---|
| 10 KB | 5 | 9.6 MB | 1.9 MB | 0.5 ms |
| 10 KB, 200 comments | 20 | 111.2 MB | 22.2 MB | 2.0 ms |
| 1 MB | 1 | 195.3 MB | 39.1 MB | 0.3 ms |
| 1 MB | 5 | 976.6 MB | 195.3 MB | 0.6 ms |
| 1 MB | 20 | 3906.3 MB | 781.3 MB | 11.9 ms |
| 10 MB | 1 | 2019.9 MB | 404.0 MB | 0.4 ms |
| 10 MB | 5 | 10099.7 MB | 2019.9 MB | 0.4 ms |

Idle writes fall to a fifth, and four passes in five cost a `stat` per document instead of an
encode and a write. The fifth pass still costs what a pass cost before, so the longest block is
unchanged; it happens a fifth as often. A document being edited is written every pass, as before.

### What this does not establish

- Times on Windows or macOS, or on a spinning disk.
- An idle document with a real Claude Code session attached through the wake watch or the channel
  shim. The MCP session here only polled. If such a session does write to the document while
  idle, B2's skip does not fire for that document and the save costs what it costs today: the
  skip's safety does not rest on this measurement, only how much it saves.
- The server's own writes after Claude has been active. It clears Claude's "working" mark about
  30 seconds after the last activity and Claude's presence after 5 minutes. Each is one change,
  after which the document is still again; the session here made no such activity before its
  window, and the window is shorter than 5 minutes.
- A document with the pointer moving or a selection held. That is not idle, and B2's skip does not
  need it to be.
- Whether the session write is noticeable to a user. Nothing here measured typing latency.

## Large-document cost, 2026-12-27 (tech-debt plan steps E1 and E2)

Not a perf-gate run. The question, from [the tech-debt plan](plans/2026-12-27-tech-debt.md): on a
5 MB document with 300 comments, and at client start-up, what costs at least 50 ms per action or
10% of start-up? Change that, and record the rest here as measured and left.

**Answer: three things did, all the same mistake, and they are changed.** Each resolved one
position by walking the document from its start, and did so once per comment or per heading, on
every action:

1. The server resolved each comment's two anchors with a walk each (`relPosToFlatOffset`), on every
   read of the comments: `tandem_getAnnotations`, `tandem_checkInbox`, each `tandem_edit`, a reload,
   a `.pmd` save.
2. The editor did the same per comment (`annotationToPmRange`) on every transaction, for the margin
   cards, and again for the decorations, the outline's counts and the export.
3. The outline measured every heading on screen (`coordsAtPos`) on every scroll event.

Now a pass builds one index and reads it (`src/server/rel-pos-flat.ts`, `pmAnchorLookup` in
`src/client/positions.ts`), and the outline finds the current heading by binary search
(`src/client/components/outline-scroll-spy.ts`). Start-up was under the bar and is unchanged.

### How it was measured

A cloud container (Linux x64, Xeon 2.1 GHz, headless Chromium), the production build on the perf
harness ports, base `02f35623`. The document is `scripts/fixtures/make-perf-doc.mjs --words 560000
--annotations 300` (5.0 MB, 955 sections, 96,484 DOM nodes); the 1 MB one is `--words 112000`.
Tool times are medians of five calls over MCP. Typing is 27 keys, one every second; scrolling is
400 wheel steps. One run before and one after, so read differences under about 15% as noise: the
unchanged rows moved by that much between the two runs.

### 5 MB document, 300 comments

| Action | Before | After |
|---|---|---|
| `tandem_getAnnotations` | 3,737 ms | 46 ms |
| `tandem_checkInbox` | 3,348 ms | 109 ms |
| Scrolling, median time between frames | 483 ms | 33 ms |
| A new AI comment appears in the margin | 19.6 s | 0.9 s |
| Accept a suggestion, click to settled | 4.4 s | 1.4 s |
| Typing, median work per key | 1,025 ms | 580 ms |
| Typing, median long task | 906 ms | 169 ms |
| Open in the window until typing works | 127 s | 57 s |
| In-process: `refreshAllRanges` over 300 comments | 3,200 ms | 23 ms |

Unchanged (before, after): `tandem_open` 4.3 s, 4.8 s. `tandem_save` 1.7 s, 1.9 s.
`tandem_getTextContent` 277 ms, 340 ms. `tandem_comment` 143 ms, 175 ms. `tandem_edit` 146 to
163 ms, 152 to 186 ms. `tandem_search` 75 to 83 ms, 80 to 94 ms. `tandem_getContext` 72 ms, 73 ms.
`tandem_getOutline` 17 ms, 18 ms. `tandem_status`, resolve and reply under 5 ms.

### 1 MB document, 300 comments (CPU profiles)

| Phase | Before | After |
|---|---|---|
| Typing 27 keys, CPU busy | 5.2 s | 2.5 s |
| Scrolling 400 steps, CPU busy | 3.3 s | 0.9 s |
| Open until typing works | 7.5 s | 6.2 s |

### Start-up

A small document, cold, five loads: the editor is visible after 415 ms (384 to 543), first paint at
204 ms. The main script is 2.1 MB and a third of it runs before the editor shows. Nothing here
reaches 10% of start-up on its own, so nothing was changed.

Four more per-edit loops were given the same shared lookup after the "after" numbers above were
taken, on review: the authorship plugin's three passes over every authorship entry on a
document-changing transaction, and the review panel's "target lost" pass over every pending
suggestion. They were not measured again, so the typing figures above do not include them.
`tests/docs/anchor-lookup-callers.test.ts` now lists every call that still resolves an anchor
without a shared lookup, with the reason each is bounded.

### Measured and left

- **Opening and saving a 5 MB file (4 s and 2 s), and `tandem_getTextContent`, `tandem_comment`
  and `tandem_edit` (0.15 to 0.3 s).** Each is one pass over the text (parse, serialise, or
  flatten it: 50 ms to flatten 5 MB), not repeated work, so there is no cheap change. They scale
  with the size of the document and are a fifth of this at 1 MB.
- **The annotation content hash: 10 ms at 5 MB.** Under the bar, so the plan's cache for it was not
  built.
- **Lazy-loading Settings and the setup wizard, and splitting server Sentry out.** Start-up is
  0.4 s and was not shown to be held up by either, so neither was built. Not measured separately.
- **Typing in a 5 MB document is still about 0.6 s per key.** What is left is inside the editor
  library: the browser's own selection update (`collapse`, about 0.12 s per key), ProseMirror
  redrawing decorations (`takeSpansForNode`), and y-prosemirror. Tandem's own remaining share is
  the word count, about 18 ms per key at 5 MB and 4 ms at 1 MB.
- **The word count's other modes** (characters, sentences, paragraphs, pages, reading time) recount
  on every transaction, cursor moves included. The default mode is cached per document. Read from
  the code, not timed.
- **Opening a 5 MB document in the window still takes about a minute**, most of it y-prosemirror
  building the ProseMirror document from the Y.Doc.

### Found and fixed on the way

With a section collapsed, the outline marked the last heading hidden inside it as the current
section, because a heading that is not drawn measures as a box at the top of the screen. The
search now leaves hidden headings out, so the collapsed heading itself is current.

Clicking an outline heading that sits inside a collapsed section scrolled to the top of the
document and left the section shut, because a heading that is not drawn has no box to scroll to.
The click now opens the sections that hide the heading first (`expandSectionsAround`). The command
palette's heading jump and the reveal of a comment's text had the same gap and got the same fix.

### What this does not establish

- Times on Windows or macOS, or in the desktop app's WebView.
- A document with many AI-written ranges (authorship colours). The decoration build for them now
  uses the same index, but the fixture had none, so that path was not timed.
- Documents with more than 300 comments, or many comments open in threads.
- Anything about a second run: each number is from one run.

## Related

- [Releases and operations map](maps/releases-and-ops.md) — the other v1.0 gates and the release process.
- [Roadmap: v1.0 exit criteria](roadmap-v1.md#v100-exit-criteria) — where the performance gate's pass conditions are set.
- [Accessibility gate results](a11y-gate-results.md) — the sibling gate's recorded runs.
- [Architecture](architecture.md) — the data flows an annotation round-trip measures.
- [Glossary: reserved harness ports](glossary.md#reserved-harness-ports) — why the perf run coexists with a running Tandem.
