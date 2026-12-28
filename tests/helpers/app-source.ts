/**
 * `src/client/App.svelte` with its comments stripped, for the source pins that
 * stand in for mounting App (only `app-mount.svelte.test.ts` mounts it, against
 * a faked server that answers a few routes). #2433 M2.
 *
 * Markup comments are cut by an `indexOf` loop, never a regex or a `.replace`
 * over `"<!--"` (CodeQL's incomplete multi-character sanitization rule): find
 * `<!--`, find the next `-->` from four characters on (as Svelte's parser
 * reads it, so `<!-->` does not close itself), cut. An opener with no closer
 * strips to the end of the file. Then script comments: `/* … *\/` blocks and
 * whole-line `//` comments (a trailing `//` on a code line is left; a `/*`
 * inside a script string or a `//` comment would be read as a comment). Each strip runs over
 * the whole file, the markup strip first: a `<!--` inside a script string or
 * any script comment (`//` or `/* *\/`) starts the markup strip and cuts to
 * the next `-->` (a lone one in the script reaches into the markup; a pair
 * inside the script cuts only the script text between them). Markup text such
 * as `accept="image/*"` would start a block strip, but App's script comes
 * before its markup, so that strip removes only later markup or CSS. These
 * limits are listed in the pin files' headers.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

export function stripAppComments(src: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = src.indexOf("<!--", from);
    if (open === -1) {
      out += src.slice(from);
      break;
    }
    out += src.slice(from, open);
    const close = src.indexOf("-->", open + 4);
    if (close === -1) break;
    from = close + 3;
  }
  return out.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** App.svelte, comment-stripped. */
export function readAppSource(): string {
  return stripAppComments(
    readFileSync(join(import.meta.dirname, "../../src/client/App.svelte"), "utf8"),
  );
}

/** `shell/BannerStack.svelte`, comment-stripped: the top banner stack
 * App.svelte mounts through one child since tech-debt step D3.10. */
export function readBannerStackSource(): string {
  return stripAppComments(
    readFileSync(join(import.meta.dirname, "../../src/client/shell/BannerStack.svelte"), "utf8"),
  );
}

/** `shell/AppDialogs.svelte`, comment-stripped: the dialogs App.svelte mounts
 * through one child since tech-debt step D3.9. A pin on a dialog's wiring
 * reads this; a pin on what App hands the dialogs reads `readAppSource()`. */
export function readDialogsSource(): string {
  return stripAppComments(
    readFileSync(join(import.meta.dirname, "../../src/client/shell/AppDialogs.svelte"), "utf8"),
  );
}

/**
 * The chat panel's mount: from the `<PanelSlot` that opens it to the first
 * `/>` after `kind="chat"`. A self-closing child or an attribute containing
 * `/>` would cut it short.
 */
export function chatMount(app: string): string {
  const kind = app.indexOf('kind="chat"');
  expect(kind, "App mounts a chat PanelSlot").toBeGreaterThan(-1);
  const start = app.lastIndexOf("<PanelSlot", kind);
  expect(start, 'kind="chat" sits on a PanelSlot').toBeGreaterThan(-1);
  const end = app.indexOf("/>", kind);
  expect(end, "the chat mount closes").toBeGreaterThan(-1);
  return app.slice(start, end);
}
