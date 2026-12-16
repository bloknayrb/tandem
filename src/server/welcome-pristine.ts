import { readFileSync } from "node:fs";

import { toLf } from "./file-io/line-endings.js";
import { packageWelcomeSamplePath } from "./sample-path.js";

// The ORIGINAL welcome text, injected by tsup into the server bundle (#2605;
// see `WELCOME_PRISTINE_TEXT` in tsup.config.ts). Absent under tsx and vitest.
declare const __WELCOME_PRISTINE__: string;
declare const __APP_VERSION__: string;

const defineValue: string | undefined =
  typeof __WELCOME_PRISTINE__ !== "undefined" ? __WELCOME_PRISTINE__ : undefined;

let warnedMissingDefine = false;

/**
 * The text Settings > Replay tutorial restores `welcome.md` to (#2605).
 *
 * In a build it is the define, so it is right even where no unedited copy is
 * left on disk: an npm install opens and autosaves the package's own
 * `sample/welcome.md`, and a desktop install's resource copy can be one an
 * older Replay autosaved into before #2728.
 *
 * Without the define (tsx dev, vitest) it reads the package root's
 * `sample/welcome.md`, the repo's working copy. A dev who edited that file
 * therefore "restores" their edit; that is the cost of not shipping a second
 * copy. A bundle that carries `__APP_VERSION__` but not this define is a
 * release built without it, where the same fallback would read the user's
 * edited copy and report success, so that case is logged once.
 */
export function pristineWelcomeText(): string {
  if (defineValue !== undefined) return defineValue;
  if (typeof __APP_VERSION__ !== "undefined" && !warnedMissingDefine) {
    warnedMissingDefine = true;
    console.error(
      "[Tandem] WARNING: __WELCOME_PRISTINE__ define missing in a built bundle — " +
        "Replay tutorial will restore the welcome text from disk, which may be the user's edit",
    );
  }
  return toLf(readFileSync(packageWelcomeSamplePath(), "utf8"));
}
