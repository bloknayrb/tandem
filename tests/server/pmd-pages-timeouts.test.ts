/** The memo of layouts that ran out of time (`pmd-pages-timeouts.ts`). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { inputId, unlessTimedOut } from "../../src/server/file-io/pmd-pages-timeouts.js";

class TimeOut extends Error {}
const isTimeOut = (e: unknown) => e instanceof TimeOut;
const refused = () => new Error("refused");
const run = (id: string, job: () => Promise<string>) =>
  unlessTimedOut(() => id, job, refused, isTimeOut);
const timesOut = () => Promise.reject(new TimeOut("time"));
const fails = () => Promise.reject(new Error("unavailable"));
const works = () => Promise.resolve("pages");

afterEach(() => vi.useRealTimers());

describe("layouts that ran out of time", () => {
  it("another failure between two time-outs leaves the count alone", async () => {
    const id = inputId("t", "other failure");
    await expect(run(id, timesOut)).rejects.toThrow("time");
    await expect(run(id, fails)).rejects.toThrow("unavailable");
    await expect(run(id, timesOut)).rejects.toThrow("time");
    await expect(run(id, works)).rejects.toThrow("refused");
  });

  it("two asks of one input that run out of time together both count", async () => {
    const id = inputId("t", "together");
    await Promise.allSettled([run(id, timesOut), run(id, timesOut)]);
    await expect(run(id, works)).rejects.toThrow("refused");
  });

  it("the refusal lasts ten minutes from the second time-out, not the first", async () => {
    vi.useFakeTimers();
    const id = inputId("t", "window");
    await expect(run(id, timesOut)).rejects.toThrow("time");
    vi.advanceTimersByTime(9 * 60_000 + 50_000);
    await expect(run(id, timesOut)).rejects.toThrow("time");
    vi.advanceTimersByTime(60_000);
    await expect(run(id, works)).rejects.toThrow("refused");
    vi.advanceTimersByTime(9 * 60_000);
    await expect(run(id, works)).resolves.toBe("pages");
  });
});
