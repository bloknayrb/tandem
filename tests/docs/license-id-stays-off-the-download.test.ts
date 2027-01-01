/**
 * The licence id goes to our update Worker with the update check, and nowhere
 * else.
 *
 * `build_updater` puts it in a header for that check. tauri-plugin-updater then
 * copies every header of the check onto `Update.headers` and sends them again
 * with the download, which goes to GitHub. So from 1.0 to 1.6.1 GitHub got the
 * id too, while the docs said that only the update service did.
 *
 * `perform_install` now clears `update.headers` before the download. An `Update`
 * cannot be built in a Rust test, so this reads the source, with comments and
 * test modules taken out: a commented-out clear does not count.
 *
 * It cannot see the plugin. After a plugin bump, check that `Update::download`
 * still takes its headers from `self.headers`.
 */
import { describe, expect, it } from "vitest";
import { matchRustBrace, rustSources } from "./rust-sources.js";

/** Without whitespace, so that rustfmt breaking a chain changes nothing. */
const squash = (code: string) => code.replace(/\s+/g, "");
const count = (text: string, needle: string) => text.split(needle).length - 1;

const crate = rustSources();
const whole = crate.map((f) => squash(f.code)).join("\n");

function performInstall(): string {
  const found = crate.filter((f) => f.code.includes("async fn perform_install("));
  expect(found.map((f) => f.rel)).toHaveLength(1);
  const { code } = found[0];
  const open = code.indexOf("{", code.indexOf("async fn perform_install("));
  return squash(code.slice(open, matchRustBrace(code, open) + 1));
}

describe("the licence id is not sent with the update download", () => {
  it("the update check still sets headers, so there is something to clear", () => {
    expect(whole).toMatch(/\.header\("[^"]+",lid\)/);
  });

  it("only perform_install downloads, once", () => {
    // Any other download would need a clear of its own.
    expect(count(whole, ".download(")).toBe(1);
    expect(count(whole, ".download_and_install(")).toBe(0);
    expect(count(performInstall(), "update.download(")).toBe(1);
  });

  it("perform_install clears the headers, unconditionally, before it downloads", () => {
    const body = performInstall();
    const clear = body.indexOf(";update.headers.clear();");
    const download = body.indexOf("update.download(");
    expect(clear, "perform_install must call `update.headers.clear();`").toBeGreaterThan(-1);
    expect(clear, "the clear must come before the download").toBeLessThan(download);

    // At the top level of the function, not inside an `if`.
    const before = body.slice(0, clear);
    expect(count(before, "{") - count(before, "}"), "the clear must not be conditional").toBe(1);

    // And nothing puts a header back, or swaps in another `Update`.
    const between = body.slice(clear + ";update.headers.clear();".length, download);
    expect(between).not.toMatch(/headers|\bupdate=|letupdate|letmutupdate/);
  });
});
