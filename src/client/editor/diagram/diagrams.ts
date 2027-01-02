import { logClientWarning } from "../../utils/client-log";
import type { DiagramResult, DrawRequest } from "./draw-diagram";

/**
 * The window's diagrams: what has been drawn, and what is waiting for the worker.
 *
 * The source comes from any file the user opens, and some of Mermaid's layouts take
 * minutes over a few kilobytes. The worker keeps that away from the window, and one
 * that is over its time is stopped.
 */

const TICK_MS = 250;
/** Counted in ticks, so that a computer going to sleep takes none of a diagram's time. */
const MAX_TICKS = 4_000 / TICK_MS;
/** The same once a few have run out of time: a document full of them would hold up the rest. */
const SHORT_TICKS = 1_000 / TICK_MS;
const PATIENCE = 3;
/** How long a drawing nobody waits for any more may still take. */
const UNWANTED_TICKS = 1_000 / TICK_MS;
/** A worker with nothing to do is let go: it holds Mermaid in memory. */
const IDLE_MS = 60_000;
/** How long the worker may take to start: it loads Mermaid. */
const START_MS = 30_000;
/** How long after the worker could not start it is tried again. */
const RETRY_MS = 10_000;
/** The characters of drawings kept, oldest out first. */
const MAX_KEPT = 10_000_000;

const TOO_SLOW: DiagramResult = { error: "This diagram takes too long to draw." };
const FAILED: DiagramResult = { error: "This diagram could not be drawn." };

const keyOf = (r: DrawRequest) => `${r.dark}:${r.background}:${r.source}`;
const sizeOf = (r: DiagramResult) => ("src" in r ? r.src.length : r.error.length);

/** One editor's side: what it waits for, and how it hears of a new drawing. */
export interface DiagramDesk {
  known(request: DrawRequest): DiagramResult | undefined;
  /** Everything it shows but has no drawing for, in order. Replaces what it asked before. */
  want(requests: readonly DrawRequest[]): void;
  /** Whether nothing can be drawn now, because the worker does not start. */
  down(): boolean;
  close(): void;
}

type Timer = ReturnType<typeof setTimeout>;

export class Diagrams {
  readonly #startWorker: () => Worker;
  #kept = new Map<string, DiagramResult>();
  #keptSize = 0;
  /** Sources that ran out of time. By source alone, or every change of theme would try again. */
  #refused = new Set<string>();
  #desks = new Set<{ wants: readonly DrawRequest[]; onDrawn: () => void }>();
  #worker: Worker | null = null;
  #ready = false;
  #down = false;
  #starting: Timer | null = null;
  #running: { request: DrawRequest; ticks: number; timer: Timer } | null = null;
  #idle: Timer | null = null;
  #retry: Timer | null = null;

  constructor(startWorker: () => Worker) {
    this.#startWorker = startWorker;
  }

  open(onDrawn: () => void): DiagramDesk {
    const desk = { wants: [] as readonly DrawRequest[], onDrawn };
    this.#desks.add(desk);
    return {
      known: (r) => this.#known(r),
      want: (wants) => {
        desk.wants = wants;
        this.#next();
      },
      down: () => this.#down,
      close: () => void this.#desks.delete(desk),
    };
  }

  #known(request: DrawRequest): DiagramResult | undefined {
    if (this.#refused.has(request.source)) return TOO_SLOW;
    const key = keyOf(request);
    const kept = this.#kept.get(key);
    if (kept) {
      // Last in the map is last to go.
      this.#kept.delete(key);
      this.#kept.set(key, kept);
    }
    return kept;
  }

  #waiting(): DrawRequest | undefined {
    for (const { wants } of this.#desks) {
      const next = wants.find((r) => !this.#known(r));
      if (next) return next;
    }
    return undefined;
  }

  #next(): void {
    if (this.#running || this.#retry) return;
    const request = this.#waiting();
    if (!request) {
      if (this.#worker) this.#idle ??= setTimeout(() => this.#stop(), IDLE_MS);
      return;
    }
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
    const worker = this.#worker ?? this.#start();
    if (!worker || !this.#ready) return;
    this.#running = { request, ticks: 0, timer: setInterval(() => this.#tick(), TICK_MS) };
    worker.postMessage(request);
  }

  #start(): Worker | null {
    try {
      const worker = this.#startWorker();
      this.#worker = worker;
      this.#starting = setTimeout(() => {
        logClientWarning("diagrams", "the worker did not start in time");
        this.#stop();
        this.#later();
      }, START_MS);
      worker.onmessage = ({ data }: MessageEvent<"ready" | DiagramResult>) => {
        if (worker !== this.#worker) return;
        if (data !== "ready") return this.#done(data);
        this.#ready = true;
        this.#down = false;
        if (this.#starting) clearTimeout(this.#starting);
        this.#starting = null;
        this.#next();
      };
      worker.onerror = (e) => {
        if (worker !== this.#worker) return;
        logClientWarning("diagrams", "the worker stopped", e);
        const wasReady = this.#ready;
        this.#stop();
        if (wasReady) this.#done(FAILED);
        else this.#later();
      };
      return worker;
    } catch (err) {
      logClientWarning("diagrams", "could not start the worker", err);
      this.#later();
      return null;
    }
  }

  /** The source stays on screen until then, which is what the file holds. */
  #later(): void {
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.#next();
    }, RETRY_MS);
    if (this.#down) return;
    this.#down = true;
    for (const { wants, onDrawn } of this.#desks) if (wants.length > 0) onDrawn();
  }

  #tick(): void {
    const running = this.#running;
    if (!running) return;
    running.ticks++;
    const limit = this.#refused.size >= PATIENCE ? SHORT_TICKS : MAX_TICKS;
    if (running.ticks >= limit) {
      this.#stop();
      this.#refused.add(running.request.source);
      this.#done(null);
    } else if (running.ticks >= UNWANTED_TICKS && !this.#isWanted(running.request)) {
      this.#stop();
      this.#done(null);
    }
  }

  #isWanted(request: DrawRequest): boolean {
    const key = keyOf(request);
    return [...this.#desks].some((d) => d.wants.some((r) => keyOf(r) === key));
  }

  /** The running request has its answer, or never will. */
  #done(result: DiagramResult | null): void {
    const running = this.#running;
    this.#running = null;
    if (!running) return;
    clearInterval(running.timer);
    if (result) this.#keep(keyOf(running.request), result);
    // By source: one that ran out of time is refused in every look.
    const isIt = (r: DrawRequest) => r.source === running.request.source;
    for (const { wants, onDrawn } of this.#desks) if (wants.some(isIt)) onDrawn();
    this.#next();
  }

  #keep(key: string, result: DiagramResult): void {
    this.#kept.set(key, result);
    this.#keptSize += sizeOf(result);
    for (const [oldest, old] of this.#kept) {
      if (this.#keptSize <= MAX_KEPT || oldest === key) break;
      this.#kept.delete(oldest);
      this.#keptSize -= sizeOf(old);
    }
  }

  #stop(): void {
    this.#worker?.terminate();
    this.#worker = null;
    this.#ready = false;
    if (this.#starting) clearTimeout(this.#starting);
    this.#starting = null;
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
  }
}

export const diagrams = new Diagrams(
  () => new Worker(new URL("./diagram.worker.ts", import.meta.url), { type: "module" }),
);
