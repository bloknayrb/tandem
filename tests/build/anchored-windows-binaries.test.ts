/**
 * Source-text pins for how the uninstall scrub starts Windows programs (#1371,
 * #2160). No compiler checks either property, and `firewall.rs` is not even
 * parsed on the Linux CI legs.
 *
 * The live tests in `firewall.rs` pass just as happily against
 * `Command::new("netsh")`, because netsh is on PATH everywhere. They prove the
 * resolver points at a real binary; only this file proves the code uses it.
 */

import { describe, expect, it } from "vitest";
import { matchRustBrace, rustSources } from "../docs/rust-sources.js";

const SOURCES = rustSources();

function code(rel: string): string {
  const file = SOURCES.find((s) => s.rel === `src-tauri/src/${rel}`);
  expect(file, `${rel} not found`).toBeDefined();
  return file?.code ?? "";
}

function body(source: string, name: string): string {
  const at = new RegExp(`\\bfn ${name}\\s*\\(`).exec(source);
  expect(at, `fn ${name} not found`).not.toBeNull();
  const open = source.indexOf("{", at?.index ?? 0);
  return source.slice(open, matchRustBrace(source, open) + 1);
}

describe("Windows programs the uninstall scrub starts", () => {
  it("run_netsh waits with a deadline, never a bare .output() (#1371)", () => {
    const netsh = body(code("firewall.rs"), "run_netsh");
    expect(netsh).toContain("output_with_timeout(");
    expect(netsh, "`.output()` blocks with no deadline").not.toMatch(/\.output\(\)/);
  });

  it.each(["firewall.rs", "uninstall_scrub.rs"])(
    "%s resolves its program through system_paths, never by bare name",
    (rel) => {
      const source = code(rel);
      expect(source).toContain("crate::system_paths::system32_exe(");
      expect(source, "positive control: this file starts a program").toContain("Command::new(");
      expect(
        source,
        "Rust resolves a bare name by searching the user-writable application directory first",
      ).not.toMatch(/Command::new\(\s*"/);
    },
  );
});
