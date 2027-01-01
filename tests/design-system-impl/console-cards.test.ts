import { describe, expect, it } from "vitest";
import { cssRulesBySelector } from "../helpers/css-source";
import { SRC_FILES } from "../helpers/src-tree";

/**
 * The Console look of an annotation card applies to its short margin forms too.
 *
 * Every rule once asked for `data-density="full"`, so a crowded card kept the
 * ordinary look beside its neighbors. The hook is `.console-card` now. Two ways
 * to break it: a new rule asks for the full form again, or a rule sets
 * `display` on a part the short forms hide (Console's selectors outweigh
 * the hiding ones in AnnotationCard.svelte). How the cards look is for
 * tests/e2e/console-cards.spec.ts.
 */

/**
 * Rules that name one form on purpose. The full form's would show what a short card hides;
 * the clamped form's give it room beside its chevron.
 */
const CARD = ':root[data-theme="console"] .console-card[data-density="full"]';
const ONE_FORM = [
  `${CARD} .ach-badge-word`,
  `${CARD} .console-badge-short`,
  `${CARD} :is(.ach-badge-word, .console-badge-short)`,
  `${CARD} > .art-root`,
  // Only a full card shows Reply, so only it keeps room for it.
  `${CARD}:has(> .art-root > .art-reply) > :is(.aca-row, .aca-undo-row, .aca-standalone)`,
  ':root[data-theme="console"] .margin-pin-btn ~ .console-card[data-density="clamped"]',
  ':root[data-theme="console"] .margin-pin-btn:has( ~ .console-card:not([data-density="clamped"]) > :is(.aca-row, .aca-undo-row, .aca-standalone), ~ .console-card[data-density="full"] > .art-root > .art-reply )',
];
const HIDDEN_PART = /\.aca-(?:row|undo-row|standalone|body)|\.art-root|annotation-snippet/;
const SHORT_FORM = ':not([data-density="full"])';

const rules = [...SRC_FILES]
  .filter(([file]) => /^src\/client\/shell\/console-.*\.css$/.test(file))
  .flatMap(([, source]) => cssRulesBySelector(source));

describe("Console annotation cards", () => {
  it("style every form of the card, not the full one alone", () => {
    const oneForm = rules
      .flatMap(({ fullSelectors }) => fullSelectors)
      .map((s) => s.replace(/\s+/g, " "))
      .filter((s) => s.replaceAll(SHORT_FORM, "").includes("data-density"));
    expect([...new Set(oneForm)].sort()).toEqual([...ONE_FORM].sort());
  });

  it("never un-hide a part the short forms leave out", () => {
    const shown = rules
      .filter(({ body }) => /(?:^|[;\s])display\s*:\s*(?!none)/.test(body))
      .flatMap(({ fullSelectors }) => fullSelectors)
      // A pseudo-element goes with its part.
      .filter((s) => HIDDEN_PART.test(s) && !s.includes("::"));
    // The full form's own thread rule is the one match, so the scan does find them.
    expect(shown.filter((s) => s.replaceAll(SHORT_FORM, "").includes("data-density"))).toHaveLength(
      1,
    );
    expect(shown.filter((s) => !s.replaceAll(SHORT_FORM, "").includes("data-density"))).toEqual([]);
  });

  it("puts the hook on every card but the dots", () => {
    expect(SRC_FILES.get("src/client/panels/AnnotationCard.svelte")).toContain(
      'class:console-card={resolvedDensity !== "stub"}',
    );
  });
});
