// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Diagrams } from "../../src/client/editor/diagram/diagrams";
import type { DiagramResult, DrawRequest } from "../../src/client/editor/diagram/draw-diagram";

/** Who is drawn when, and what happens to one that never ends. The worker is a stand-in. */

class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  asked: string[] = [];
  ended = false;
  postMessage = (r: DrawRequest) => void this.asked.push(r.source);
  terminate = () => void (this.ended = true);
  ready = () => this.onmessage?.({ data: "ready" });
  answer = (result: DiagramResult = { src: "data:,x", width: 1, height: 1 }) =>
    this.onmessage?.({ data: result });
}

let workers: FakeWorker[];
let all: Diagrams;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  workers = [];
  all = new Diagrams(() => {
    workers.push(new FakeWorker());
    return workers.at(-1) as unknown as Worker;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ask = (source: string, dark = false): DrawRequest => ({
  source,
  dark,
  background: dark ? "#000000" : "#ffffff",
});
const SLOW = { error: "This diagram takes too long to draw." };

/** A desk that asks again for what it still lacks, as an editor's rebuild does. */
function desk(...sources: string[]) {
  let wanted = sources.map((s) => ask(s));
  let heard = 0;
  const rewant = () => d.want(wanted.filter((r) => !d.known(r)));
  const d = all.open(() => {
    heard++;
    rewant();
  });
  rewant();
  return {
    d,
    heard: () => heard,
    want: (...s: string[]) => {
      wanted = s.map((x) => ask(x));
      rewant();
    },
  };
}

describe("Diagrams", () => {
  it("starts no worker until something is asked for", () => {
    all.open(() => {});
    expect(workers).toHaveLength(0);
  });

  it("draws one at a time, in order, and remembers them", () => {
    const { d, heard } = desk("a", "b");
    expect(workers[0].asked).toEqual([]);
    workers[0].ready();
    expect(workers[0].asked).toEqual(["a"]);
    workers[0].answer();
    workers[0].answer({ error: "no" });
    expect(workers[0].asked).toEqual(["a", "b"]);
    expect(d.known(ask("a"))).toMatchObject({ width: 1 });
    expect(d.known(ask("b"))).toEqual({ error: "no" });
    expect(d.known(ask("a", true))).toBeUndefined();
    expect(heard()).toBe(2);
  });

  it("skips what was typed past", () => {
    const { want, heard } = desk("a");
    workers[0].ready();
    want("ab");
    want("abc");
    workers[0].answer();
    expect(workers[0].asked).toEqual(["a", "abc"]);
    // And nobody is told of it.
    expect(heard()).toBe(0);
  });

  it("stops one that runs out of time, goes on with the rest, and never tries it again", () => {
    const { d } = desk("slow", "b");
    workers[0].ready();
    vi.advanceTimersByTime(3_900);
    expect(workers[0].ended).toBe(false);
    vi.advanceTimersByTime(200);
    expect(workers[0].ended).toBe(true);
    expect(d.known(ask("slow"))).toEqual(SLOW);
    expect(d.known(ask("slow", true))).toEqual(SLOW);
    workers[1].ready();
    expect(workers[1].asked).toEqual(["b"]);
  });

  it("gives less time once three have run out of it", () => {
    desk("a", "b", "c", "d");
    for (let i = 0; i < 3; i++) {
      workers[i].ready();
      vi.advanceTimersByTime(4_000);
    }
    workers[3].ready();
    vi.advanceTimersByTime(1_000);
    expect(workers[3].ended).toBe(true);
  });

  it("stops one that nobody waits for any more, without holding it against the source", () => {
    const { d, want } = desk("a");
    workers[0].ready();
    want();
    vi.advanceTimersByTime(1_000);
    expect(workers[0].ended).toBe(true);
    expect(d.known(ask("a"))).toBeUndefined();
  });

  it("does not take a worker's late answer for another's", () => {
    const { d } = desk("slow", "b");
    workers[0].ready();
    vi.advanceTimersByTime(4_000);
    workers[1].ready();
    workers[0].answer();
    expect(d.known(ask("b"))).toBeUndefined();
  });

  it("tries again later when the worker can't start", () => {
    desk("a");
    workers[0].onerror?.({ message: "404" });
    vi.advanceTimersByTime(9_000);
    expect(workers).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(workers).toHaveLength(2);
    workers[1].ready();
    expect(workers[1].asked).toEqual(["a"]);
  });

  it("says it is down while the worker does not start, and until one does", () => {
    const { d, heard } = desk("a");
    expect(d.down()).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect([workers[0].ended, d.down(), heard()]).toEqual([true, true, 1]);
    vi.advanceTimersByTime(10_000);
    workers[1].onerror?.({ message: "404" });
    // Once is enough: nothing has changed.
    expect([d.down(), heard()]).toEqual([true, 1]);
    vi.advanceTimersByTime(10_000);
    workers[2].ready();
    expect(d.down()).toBe(false);
    workers[2].answer();
    expect([d.known(ask("a")) !== undefined, heard()]).toEqual([true, 2]);
    // The time to start was for starting.
    vi.advanceTimersByTime(40_000);
    expect(workers[2].ended).toBe(false);
  });

  it("gives up on the one it was drawing when the worker falls over", () => {
    const { d } = desk("a", "b");
    workers[0].ready();
    workers[0].onerror?.({ message: "out of memory" });
    expect(d.known(ask("a"))).toEqual({ error: "This diagram could not be drawn." });
    workers[1].ready();
    expect(workers[1].asked).toEqual(["b"]);
  });

  it("lets an idle worker go, and starts one when it is needed", () => {
    const { want } = desk("a");
    workers[0].ready();
    workers[0].answer();
    vi.advanceTimersByTime(60_000);
    expect(workers[0].ended).toBe(true);
    want("b");
    expect(workers).toHaveLength(2);
  });

  it("serves every open editor, and none that has closed", () => {
    const [one, two] = [desk("a"), desk("b")];
    workers[0].ready();
    two.d.close();
    workers[0].answer();
    expect(workers[0].asked).toEqual(["a"]);
    expect([one.heard(), two.heard()]).toEqual([1, 0]);
  });

  it("forgets the oldest drawings past its limit", () => {
    const { d } = desk("a", "b", "c");
    workers[0].ready();
    const big = { src: "x".repeat(4_000_000), width: 1, height: 1 };
    workers[0].answer(big);
    workers[0].answer(big);
    d.want([ask("c")]);
    workers[0].answer(big);
    expect(["a", "b", "c"].filter((s) => d.known(ask(s)))).toHaveLength(2);
    expect(d.known(ask("c"))).toBeDefined();
  });
});
