/**
 * The pages worker answers every request, whatever went wrong in it: an error
 * that escaped `handle` would end the worker, and with it the kept layout of
 * every open `.pmd`.
 */
import { describe, expect, it, vi } from "vitest";
import { handle } from "../../../src/server/file-io/pmd-pages-worker.js";

describe("pmd pages worker", () => {
  it("answers an unexpected error as bad output instead of throwing out of the worker", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    // A module that is no module: PmdLayout's instantiation throws a TypeError.
    handle({ id: 6, kind: "init", module: {} } as unknown as Parameters<typeof handle>[0]);
    const message = {
      id: 7,
      kind: "layout",
      key: "k",
      text: "%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\nHello.\n%PMD:end\n",
    } as unknown as Parameters<typeof handle>[0];
    expect(handle(message)).toEqual({ id: 7, ok: false, failure: "bad-output" });
    // The error's name only: a message could quote the file.
    expect(quiet).toHaveBeenCalledWith("[pmd-pages] request failed:", expect.any(String));
    quiet.mockRestore();
  });
});
