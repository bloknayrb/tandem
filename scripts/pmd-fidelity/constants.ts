/** The fidelity check's fixed lists, apart from its entry point so a test can read them. */

export const SAMPLES = ["fidelity", "article", "form", "invoice", "report"] as const;

/** The desktop's zoom steps (`useWebViewZoom`: `ZOOM_MIN` 0.5 to `ZOOM_MAX` 2.0 by 0.1). */
export const ZOOM_STEPS = Array.from(
  { length: 16 },
  (_, i) => Math.round((0.5 + i / 10) * 10) / 10,
);

export const LEGS = ["chromium", "webkit", "msedge"] as const;
export type Leg = (typeof LEGS)[number];

/**
 * Legs whose 6b (end-to-end) run is a required check (ADR rule 7). Empty while
 * editing on the page is dark. Each engine's dated issue ("By 2027-03-31: make
 * pmd-fidelity 6b required for <engine>") is met when its leg is listed here.
 */
export const REQUIRED_LEGS: readonly Leg[] = [];
