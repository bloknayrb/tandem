/**
 * Self-test for the fetch stub every consumer and channel spec stands on
 * (#2631). Its dispatch used to answer with the FIRST matching registration,
 * so a later `stub.on(url, …)` for the same URL never took effect and the
 * cases that re-register mid-test (`mode-cache.test.ts`) asserted against
 * the first handler only, passing whatever the code under test did.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFetchStub } from "./fetch-harness.js";

describe("createFetchStub dispatch", () => {
  let stub: ReturnType<typeof createFetchStub>;
  beforeEach(() => {
    stub = createFetchStub();
    stub.install();
  });
  afterEach(() => {
    stub.restore();
  });

  it("a re-registration for the same URL replaces the earlier handler", async () => {
    stub.on("/api/mode", () => new Response("first"));
    expect(await (await fetch("http://h/api/mode")).text()).toBe("first");
    stub.on("/api/mode", () => new Response("second"));
    expect(await (await fetch("http://h/api/mode")).text()).toBe("second");
    stub.on("/api/mode", () => new Response("third"));
    expect(await (await fetch("http://h/api/mode")).text()).toBe("third");
  });

  it("when two registered substrings match one URL, the newer answers", async () => {
    stub.on("/api", () => new Response("broad"));
    stub.on("/api/mode", () => new Response("narrow"));
    expect(await (await fetch("http://h/api/mode")).text()).toBe("narrow");
    stub.on("/api", () => new Response("broad again"));
    expect(await (await fetch("http://h/api/mode")).text()).toBe("broad again");
  });

  it("a re-registration leaves other URLs' handlers alone, and unmatched URLs still throw", async () => {
    stub.on("/api/mode", () => new Response("mode"));
    stub.on("/api/events", () => new Response("events"));
    stub.on("/api/mode", () => new Response("mode 2"));
    expect(await (await fetch("http://h/api/events")).text()).toBe("events");
    expect(await (await fetch("http://h/api/mode")).text()).toBe("mode 2");
    await expect(fetch("http://h/api/other")).rejects.toThrow(/Unhandled fetch/);
    expect(stub.calls.map((c) => c.url)).toEqual([
      "http://h/api/events",
      "http://h/api/mode",
      "http://h/api/other",
    ]);
  });
});
