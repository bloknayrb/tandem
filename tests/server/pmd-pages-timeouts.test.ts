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

  it("a clock set back ends the refusal rather than stretching it", async () => {
    vi.useFakeTimers();
    const id = inputId("t", "clock back");
    await expect(run(id, timesOut)).rejects.toThrow("time");
    await expect(run(id, timesOut)).rejects.toThrow("time");
    vi.setSystemTime(Date.now() - 24 * 60 * 60_000);
    await expect(run(id, works)).resolves.toBe("pages");
  });

  it("an expired record is dropped, so nothing is named on a later success", async () => {
    vi.useFakeTimers();
    await expect(run(inputId("t", "old"), timesOut)).rejects.toThrow("time");
    vi.advanceTimersByTime(10 * 60_000);
    let named = 0;
    const counted = () => {
      named++;
      return inputId("t", "fresh");
    };
    await expect(unlessTimedOut(counted, works, refused, isTimeOut)).resolves.toBe("pages");
    expect(named).toBe(0);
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
