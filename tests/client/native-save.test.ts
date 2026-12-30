/** The native save window's answers, against the Rust module that gives them. */

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../src/client/tauri/runtime", () => ({ isTauriRuntime: () => true }));

import { type FileToSave, saveWhereChosen } from "../../src/client/utils/native-save.js";
import { MAX_FILE_SIZE } from "../../src/shared/constants.js";

const RUST = readFileSync(
  path.join(import.meta.dirname, "../../src-tauri/src/comments_export.rs"),
  "utf8",
);
const file: FileToSave = {
  save: (invoke) => invoke("save_pmd_copy"),
  download: { content: "", fileName: "a.pmd", mime: "" },
  unwritten: "UNWRITTEN",
  failed: "FAILED",
};
afterEach(() => vi.restoreAllMocks());

describe("saveWhereChosen", () => {
  it("has words for every code the native side answers with", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const codes = [...RUST.matchAll(/^const [A-Z_]+: &str = "([a-z-]+)";$/gm)].map((m) => m[1]);
    const told = new Map<string, string>();
    for (const code of codes.filter((c) => c !== "document")) {
      invoke.mockRejectedValueOnce(code);
      const outcome = await saveWhereChosen(file);
      told.set(code, outcome.kind === "failed" ? outcome.message : outcome.kind);
    }
    // The window made the contents itself, so the user can do nothing about these two.
    const unnamed = [...told].filter(([, words]) => words === "FAILED").map(([code]) => code);
    expect(unnamed).toEqual(["not-a-pdf", "not-a-pmd"]);
    expect(told.get("write-failed")).toBe("UNWRITTEN");
    expect(new Set(told.values()).size).toBe(told.size - 1);
    expect(told.size).toBeGreaterThanOrEqual(8);
  });

  it("is given as large a .pmd as Tandem opens", () => {
    const [, mb] = /const MAX_PMD_BYTES: usize = (\d+) \* 1024 \* 1024;/.exec(RUST) ?? [];
    expect(Number(mb) * 1024 * 1024).toBe(MAX_FILE_SIZE);
  });
});
