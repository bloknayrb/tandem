import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { agentColor } from "../../src/client/utils/agent-color";
import type { ModelProvider } from "../../src/shared/models/contract";
import type { AgentIdentity } from "../../src/shared/types";
import { stripCssComments } from "../helpers/css-source";
import {
  BLOCKS,
  contrast,
  INDEX_HTML,
  mixSrgb,
  oklchToSrgb,
  parseColor,
  type Rgb,
  THEME_NAMES,
  type Theme,
  token,
  worstHue,
} from "../helpers/theme-colors";

/**
 * ADR-039 item 20, read over both local-model agent tokens (#1123): every place
 * `--tandem-agent-local-ollama` / `--tandem-agent-local-llamacpp` colours TEXT
 * reaches 4.5:1 against the ground it sits on, and every place they colour a
 * non-text mark reaches 3:1 — in the light, warm and dark themes.
 *
 * Why a Node test rather than only the canvas-measured E2E sweep
 * (`tests/e2e/token-contrast.spec.ts`, which carries the plain-surface pairs
 * too): the chat bubble's ground is `color-mix(in srgb, <agent> 10%, surface)`,
 * a mix of the very token being measured, which no `--tandem-*` variable names,
 * so the E2E `add(fgVar, bgVar)` shape cannot express it. And this runs in
 * `check` on every PR, where the E2E suite needs a browser.
 *
 * The values and the maths are `tests/helpers/theme-colors.ts`.
 */

const ROOT = join(import.meta.dirname, "..", "..");

// ---------------------------------------------------------------------------
// The tokens under test, read from the one module that maps providers to them
// ---------------------------------------------------------------------------

const LOCAL_PROVIDERS: ModelProvider[] = [
  "local-ollama",
  "local-llamacpp",
  "local-lmstudio",
  "local-other",
];

function varName(css: string): string {
  const m = /^var\((--[a-z0-9-]+)\)$/.exec(css);
  if (!m) throw new Error(`agentColor returned ${css}, not a bare var()`);
  return m[1];
}

const LOCAL_TOKENS = [
  ...new Set(
    LOCAL_PROVIDERS.map((provider) =>
      varName(agentColor({ provider, modelId: "m", displayName: "m" } as unknown as AgentIdentity)),
    ),
  ),
];

// ---------------------------------------------------------------------------
// Where they are painted. Kept in step with the consumer inventory below; the
// two grounds that are defined in component source (the bubble's mix and the
// card tints) are READ from that source, never copied here, so a change there
// is measured rather than missed.
// ---------------------------------------------------------------------------

type Ground = { name: string; rgb: (theme: Theme, fg: Rgb) => Rgb };
const plain = (t: string): Ground => ({ name: t, rgb: (theme) => token(theme, t) });

const readSrc = (rel: string) => readFileSync(join(ROOT, rel), "utf-8").replace(/\r\n/g, "\n");

/** The identified chat bubble's ground: `color-mix(in srgb, <agent> p%, <var>)`
 *  in `ChatPanel.svelte`'s `.chat-bubble.claude.identified` rule. */
function bubbleMix(): { percent: number; over: string } {
  const src = stripCssComments(readSrc("src/client/panels/ChatPanel.svelte"));
  const rule = /\.chat-bubble\.claude\.identified\s*\{([^}]*)\}/.exec(src)?.[1];
  if (!rule) throw new Error("ChatPanel.svelte: no .chat-bubble.claude.identified rule");
  const m =
    /(?:^|;|\s)background:\s*color-mix\(\s*in srgb\s*,\s*var\(--chat-agent-color\)\s+([\d.]+)%\s*,\s*var\((--tandem-[a-z0-9-]+)\)\s*\)\s*;/.exec(
      rule,
    );
  if (!m)
    throw new Error(
      `ChatPanel.svelte: the identified bubble's background is not a form this test reads: ${rule.trim()}`,
    );
  return { percent: Number(m[1]), over: m[2] };
}

/** Every ground an annotation card can have: each `getCardTint` return, and the
 *  review-target override `AnnotationCard.svelte` puts in its place. */
function cardGrounds(): string[] {
  const helpers = readSrc("src/client/panels/annotation-card-helpers.ts");
  const body = /export function getCardTint\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(helpers)?.[1];
  if (!body) throw new Error("annotation-card-helpers.ts: getCardTint not found");
  const returns = [...body.matchAll(/return\s+([^;]+);/g)].map((r) => r[1].trim());
  const tints = returns.map((r) => {
    const v = /^"var\((--tandem-[a-z0-9-]+)\)"$/.exec(r);
    if (!v) throw new Error(`getCardTint returns a form this test cannot read: ${r}`);
    return v[1];
  });
  const card = readSrc("src/client/panels/AnnotationCard.svelte");
  const bg =
    /const cardBg = \$derived\(isReviewTarget \? "var\((--tandem-[a-z0-9-]+)\)" : cardTint\);/.exec(
      card,
    );
  if (!bg)
    throw new Error("AnnotationCard.svelte: cardBg is not `isReviewTarget ? var(--x) : cardTint`");
  if (tints.length < 3)
    throw new Error(`getCardTint: expected its three author tints, read ${tints.length}`);
  return [...new Set([...tints, bg[1]])];
}

const BUBBLE = bubbleMix();
const CARD_GROUNDS = cardGrounds();

/**
 * TEXT, 4.5:1.
 *  - Chat author label (`ChatPanel.svelte`, `chat-author-*`) on the identified
 *    bubble, whose ground is `color-mix(in srgb, <agent> 10%, --tandem-surface)`.
 *  - Reply byline (`CommentThread.svelte` `.ct-author`, pinned in
 *    `reply-thread.test.ts`) on the annotation card it renders inside. The card
 *    is tinted by its ROOT author (`getCardTint`): claude, user or import
 *    (a promoted import keeps its ground), or `--tandem-accent-bg` while it is
 *    the review target. A local model can reply on any of them.
 *  - `--tandem-bg` and `--tandem-surface`: the panel grounds those sit on,
 *    included as a margin so a later consumer on a plain panel is covered.
 */
const TEXT_GROUNDS: Ground[] = [
  {
    name: `chat bubble (agent ${BUBBLE.percent}% over ${BUBBLE.over})`,
    rgb: (theme, fg) => mixSrgb(fg, BUBBLE.percent / 100, token(theme, BUBBLE.over)),
  },
  ...CARD_GROUNDS.map(plain),
  ...["--tandem-surface", "--tandem-bg"].filter((t) => !CARD_GROUNDS.includes(t)).map(plain),
];

/**
 * NON-TEXT, 3:1 (SC 1.4.11). Card-header dot and note ring and the reply's dot
 * (on the card tints, covered above at 4.5 already); peek-strip dot (rail,
 * `--tandem-surface-muted`); margin leader and decoration underline (the page:
 * `--tandem-page-paper`, and `--tandem-bg` around it, a text ground above).
 */
const NON_TEXT_GROUNDS: Ground[] = [plain("--tandem-surface-muted"), plain("--tandem-page-paper")];

describe("local agent tokens are readable (ADR-039 item 20)", () => {
  it("covers both local tokens", () => {
    expect(LOCAL_TOKENS.sort()).toEqual([
      "--tandem-agent-local-llamacpp",
      "--tandem-agent-local-ollama",
    ]);
  });

  const rows: Array<[string, Theme, string, number]> = [];
  for (const theme of THEME_NAMES)
    for (const t of LOCAL_TOKENS) {
      for (const g of TEXT_GROUNDS) rows.push([t, theme, g.name, 4.5]);
      for (const g of NON_TEXT_GROUNDS) rows.push([t, theme, g.name, 3]);
    }

  const grounds = new Map([...TEXT_GROUNDS, ...NON_TEXT_GROUNDS].map((g) => [g.name, g]));

  // Every pair at every accent hue the Settings slider can set (0–360, step 1):
  // `--tandem-accent-bg` follows it, and the worst hue is the one asserted.
  it.each(rows)(
    "%s in %s on %s reaches %s:1 at every accent hue",
    (tokenName, theme, groundName, min) => {
      const worst = worstHue(() => {
        const fg = token(theme, tokenName);
        return contrast(fg, grounds.get(groundName)!.rgb(theme, fg));
      });
      expect(
        // Unrounded: WCAG's thresholds are exact, so 4.497 does not pass 4.5.
        worst.ratio,
        `${tokenName} on ${groundName} (${theme}) is ${worst.ratio.toFixed(2)}:1 at accent hue ${worst.hue}`,
      ).toBeGreaterThanOrEqual(min);
    },
  );

  it("Slate only overrides tokens Console sets", () => {
    const strays = [...BLOCKS.slate.keys()].filter((name) => !BLOCKS.console.has(name));
    // Its own frame's colors, read only by shell/console-slate.css.
    expect(strays).toEqual([
      "--tandem-lcars-panel",
      "--tandem-lcars-panel-fg",
      "--tandem-lcars-white",
      "--tandem-lcars-pale",
    ]);
  });

  it("reads its source-defined grounds: the bubble's mix and every card ground", () => {
    expect(BUBBLE.percent).toBeGreaterThan(0);
    expect(CARD_GROUNDS).toContain("--tandem-accent-bg");
    expect(CARD_GROUNDS.length).toBeGreaterThanOrEqual(4);
  });

  it("the resolver refuses a value it cannot read", () => {
    expect(() => parseColor("light", "rgb(1 2 3)")).toThrow(/cannot parse/);
    expect(() => parseColor("light", "var(--tandem-no-such-token)")).toThrow(/not declared/);
  });

  it("the converter agrees with known sRGB anchors", () => {
    const white = oklchToSrgb(1, 0, 0);
    expect(white.map((v) => Number(v.toFixed(3)))).toEqual([1, 1, 1]);
    // oklch(0.627955 0.257683 29.2339) is sRGB red.
    const red = oklchToSrgb(0.627955, 0.257683, 29.2339);
    expect(red.map((v) => Number(v.toFixed(2)))).toEqual([1, 0, 0]);
    expect(Number(contrast([0, 0, 0], [1, 1, 1]).toFixed(1))).toBe(21);
  });

  it("high contrast does not override the agent tokens; forced colours map them to CanvasText", () => {
    const hc = /\[data-high-contrast="true"\]\s*\{([^}]*)\}/.exec(INDEX_HTML)?.[1] ?? "";
    expect(hc).not.toContain("--tandem-agent-local");
    const forced = /@media \(forced-colors: active\)\s*\{([\s\S]*?)\n {6}\}/.exec(INDEX_HTML)?.[1];
    expect(forced, "forced-colors block not found").toBeTruthy();
    for (const t of LOCAL_TOKENS) expect(forced).toMatch(new RegExp(`${t}: CanvasText;`));
  });
});

// ---------------------------------------------------------------------------
// Consumer inventory: the grounds above are only as good as this list.
// ---------------------------------------------------------------------------

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (/\.(svelte|ts)$/.test(name)) out.push(p);
  }
  return out;
}

describe("agent colour consumers (ADR-039 item 20 inventory)", () => {
  it("every reader of the local tokens is one this file measures", () => {
    const files = sourceFiles(join(ROOT, "src", "client"));
    const callers = files
      .filter((f) => /\bagent(Tint)?Color\(/.test(stripCssComments(readFileSync(f, "utf-8"))))
      .map((f) => relative(ROOT, f).replace(/\\/g, "/"))
      .filter((f) => f !== "src/client/utils/agent-color.ts")
      .sort();
    // A new file here is a new place an agent colour is painted: decide whether
    // it is text or non-text, add its ground above, then add it to this list.
    expect(callers).toEqual([
      "src/client/editor/extensions/annotation.ts", // underline (non-text, page)
      "src/client/panels/AnnotationCardHeader.svelte", // dot + note ring (non-text, card)
      "src/client/panels/ChatPanel.svelte", // author label (text, bubble)
      "src/client/panels/CommentThread.svelte", // reply byline (text, card) + dot
      "src/client/panels/marginLeaderGeometry.ts", // leader (non-text, page)
      // The peek strip's dot (non-text, rail) and the mark on Console's scale
      // (non-text; an edge of --tandem-lcars-ink, the page's black, is its ground).
      "src/client/panels/peek-preview.ts",
    ]);
    const direct = files
      .filter((f) => readFileSync(f, "utf-8").includes("--tandem-agent-local-"))
      .map((f) => relative(ROOT, f).replace(/\\/g, "/"));
    expect(direct, "the local tokens are read only through agent-color.ts").toEqual([
      "src/client/utils/agent-color.ts",
    ]);
  });
});
