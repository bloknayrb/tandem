/** The fidelity check's fixed lists, apart from its entry point so a test can read them. */

export const SAMPLES = ["fidelity", "article", "form", "invoice", "report"] as const;

/**
 * Where a sample lives: `fidelity` is Tandem's own (tests/fixtures/pmd-fidelity/),
 * the rest are the spec's vendored samples (tests/fixtures/pmd/).
 */
export function samplePath(name: (typeof SAMPLES)[number]): string {
  return name === "fidelity"
    ? "tests/fixtures/pmd-fidelity/fidelity.pmd"
    : `tests/fixtures/pmd/${name}.pmd`;
}

/** The hand-written golden counts for every sample. */
export const GOLDEN_PATH = "tests/fixtures/pmd-fidelity/fidelity-golden.json";

/**
 * The scales checked, each as CSS zoom and as a device pixel ratio, within the
 * range `useWebViewZoom` keeps (`ZOOM_MIN` 0.5 to `ZOOM_MAX` 2.0): every 0.1
 * (which also holds the 20% steps of Tauri's zoom-key polyfill on macOS and
 * Linux), plus the WebView2 zoom levels in that range that are off the grid,
 * which are also the common Windows display scalings (2/3, 0.75, 1.25 and
 * 1.75; Chromium's "67%" is 2/3). A scale outside this list is unchecked, and
 * ADR-063 rule 7 refuses editing there.
 */
export const ZOOM_STEPS = [
  ...Array.from({ length: 16 }, (_, i) => Math.round((0.5 + i / 10) * 10) / 10),
  2 / 3,
  0.75,
  1.25,
  1.75,
].sort((a, b) => a - b);

/** A step as printed and as `bounds.json` lists it: two decimals (2/3 is 0.67). */
export function stepName(zoom: number): number {
  return Number(zoom.toFixed(2));
}

export const LEGS = ["chromium", "webkit", "msedge"] as const;
export type Leg = (typeof LEGS)[number];

/**
 * Legs whose fidelity run (6a, this check) is a required check. Empty while
 * editing on the page is dark. An engine is offered editing on the page only
 * when it is listed here and in `REQUIRED_6B_LEGS` (ADR rule 7,
 * `tests/shared/pmd-edit-on-pages.test.ts`).
 */
export const REQUIRED_LEGS: readonly Leg[] = [];

/**
 * Legs whose end-to-end run (6b, the `pmd-edit-6b` CI job over
 * `tests/pmd-edit/`) is a required check (ADR rule 7). Empty while editing on
 * the page is dark. Each engine's dated issue ("By 2027-03-31: make
 * pmd-fidelity 6b required for <engine>": #2864 Chromium, #2865 Edge, #2866
 * WebKit) is met when its leg is listed here and its job leg is required.
 */
export const REQUIRED_6B_LEGS: readonly Leg[] = [];
