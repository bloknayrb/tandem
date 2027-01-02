import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CALLOUT_LOOKS } from "../../src/shared/callout";
import { cssRules, styleBlocks } from "../helpers/css-source";
import {
  contrast,
  mixSrgb,
  type Rgb,
  THEME_NAMES,
  type Theme,
  token,
  worstHue,
} from "../helpers/theme-colors";

/**
 * Callouts and `==marked==` words can be read in every theme: any ink a note's text can
 * have reaches 4.5:1 on each box and each mark, and so does a callout's title. Which
 * colors a box has is read from `editor.css`.
 */

const CSS = styleBlocks(join(import.meta.dirname, "../../src/client/editor/editor.css"));
const RULES = cssRules(CSS);

/** The value of `name` for one look: its own rule's, or the plain callout's. */
function calloutToken(look: string, name: string): string {
  const valueIn = (isIt: (selector: string) => boolean) =>
    RULES.filter(([selector]) => isIt(selector))
      .map(([, body]) => new RegExp(`${name}:\\s*var\\((--tandem-[a-z-]+)\\)`).exec(body)?.[1])
      .find(Boolean);
  const own = valueIn((s) => s.includes(`[data-callout="${look}"]`));
  const value = own ?? valueIn((s) => s === ".tandem-editor blockquote:where(.callout)");
  if (!value) throw new Error(`no ${name} for ${look}`);
  return value;
}

/** How much of an author's color is in the text that author wrote. */
function authorInk(author: "user" | "claude"): (theme: Theme) => Rgb {
  const mix = new RegExp(
    `data-tandem-author="${author}"\\]\\s*\\{\\s*color: color-mix\\(in srgb, var\\(--tandem-author-${author}\\) (\\d+)%, var\\(--tandem-fg\\)\\)`,
  ).exec(CSS);
  if (!mix) throw new Error(`no ink for ${author}`);
  return (t) =>
    mixSrgb(token(t, `--tandem-author-${author}`), Number(mix[1]) / 100, token(t, "--tandem-fg"));
}

const INKS: Record<string, (theme: Theme) => Rgb> = {
  text: (t) => token(t, "--tandem-fg"),
  link: (t) => token(t, "--tandem-accent-fg-strong"),
  "your text": authorInk("user"),
  "Claude's text": authorInk("claude"),
};
const MUTED = { "a quote's text": (t: Theme) => token(t, "--tandem-fg-muted") };

const readable = (ink: (t: Theme) => Rgb, ground: string, theme: Theme) =>
  worstHue(() => contrast(ink(theme), token(theme, ground))).ratio;

describe.each(THEME_NAMES)("in %s", (theme) => {
  it.each(CALLOUT_LOOKS)("a %s callout", (look) => {
    const ground = calloutToken(look, "--callout-bg");
    for (const [name, ink] of Object.entries(INKS))
      expect(readable(ink, ground, theme), `${name} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    // The title and the kind's name are text in the icon's color.
    const icon = calloutToken(look, "--callout-ink");
    expect(
      readable((t) => token(t, icon), ground, theme),
      `${icon} on ${ground}`,
    ).toBeGreaterThanOrEqual(4.5);
  });

  it.each(["red", "orange", "yellow", "green", "blue", "purple"])("a %s mark", (color) => {
    for (const [name, ink] of Object.entries({ ...INKS, ...MUTED }))
      expect(readable(ink, `--tandem-mark-${color}`, theme), name).toBeGreaterThanOrEqual(4.5);
  });
});

it("every look has an icon of its own", () => {
  const icons = CALLOUT_LOOKS.filter((l) => l !== "note").map(
    (l) =>
      new RegExp(`data-callout="${l}"\\] \\{\\s*--callout-icon: (url\\([^)]*\\))`).exec(CSS)?.[1],
  );
  expect(new Set(icons).size).toBe(CALLOUT_LOOKS.length - 1);
  expect(icons).not.toContain(undefined);
});
