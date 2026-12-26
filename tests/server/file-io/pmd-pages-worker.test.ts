/**
 * The pages worker answers every request, whatever went wrong in it: an error
 * that escaped `handle` would end the worker, and with it the kept layout of
 * every open `.pmd`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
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

  it("reads a layout's font assets when it is laid out, only while faces are offered", async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const module = await WebAssembly.compile(
      readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")),
    );
    const ask = (m: object) => handle(m as Parameters<typeof handle>[0]);
    ask({ id: 1, kind: "init", module, fonts: true });
    const text = readFileSync(path.join(root, "tests/fixtures/pmd/report.pmd"), "utf8");
    const laid = ask({ id: 2, kind: "layout", key: "r", text });
    expect(laid).toMatchObject({ id: 2, ok: true });
    expect(ask({ id: 3, kind: "fonts-source", key: "nope", have: "" })).toEqual({
      id: 3,
      ok: false,
      failure: "gone",
    });
    const read = ask({ id: 4, kind: "fonts-source", key: "r", have: "" }) as {
      source: { ok: boolean; faceSet: string; assets: unknown[] };
    };
    expect(read.source.ok).toBe(true);
    expect(read.source.assets.length).toBeGreaterThan(0);
    const same = ask({ id: 5, kind: "fonts-source", key: "r", have: read.source.faceSet });
    expect(same).toMatchObject({ ok: true, source: { same: true } });
    // The layout is still kept: a page still draws.
    expect(ask({ id: 6, kind: "page", key: "r", index: 0 })).toMatchObject({ ok: true });
    // While faces are not offered, a layout keeps no font assets (and no text).
    ask({ id: 7, kind: "init", module, fonts: false });
    ask({ id: 8, kind: "layout", key: "d", text });
    expect(ask({ id: 9, kind: "fonts-source", key: "d", have: "" })).toEqual({
      id: 9,
      ok: true,
      source: { ok: false, reason: "font-asset" },
    });
  });
});
