/**
 * Worker entry for `pmd-pages.ts`: lays `.pmd` files out into pages with the
 * layout engine (`pmd/layout-engine.ts`) and draws them one at a time.
 *
 * Unlike the parse worker it lives on between jobs, because a page is drawn
 * from a laid-out instance (about 2 ms a page) and a file's pages are asked for
 * as they scroll into view: laying the file out again for each would cost the
 * whole layout every time. It keeps the last `MAX_KEPT` laid-out files.
 *
 * Bundled as its own tsup entry, `dist/server/file-io/pmd-pages-worker.js`. It
 * imports the engine and the container reader and nothing else: no server
 * module with an import-time side effect, no log sink, no store
 * (`tests/server/file-io/pmd-pages-worker-graph.test.ts`). Its console goes to the
 * stream the parent pipes to stderr (stdout is reserved, Critical Rule 3).
 */
import { parentPort } from "node:worker_threads";
import {
  PmdEngineError,
  PmdLayout,
  type PmdLayoutInfo,
  prepareForLayout,
  type WasmModule,
} from "./pmd/layout-engine.js";

/** Laid-out files kept for drawing: each holds up to the module's memory cap. */
export const MAX_KEPT = 2;

export type PagesRequest =
  | { id: number; kind: "init"; module: WasmModule }
  | { id: number; kind: "layout"; key: string; text: string }
  | { id: number; kind: "page"; key: string; index: number }
  | { id: number; kind: "drop"; key: string };

export interface LaidOut {
  info: PmdLayoutInfo;
  hadLayout: boolean;
  replacedImages: number;
}

export type PagesFailure = "not-pmd" | "trap" | "too-large" | "bad-output" | "refused" | "gone";

export type PagesReply =
  | { id: number; ok: true; laidOut?: LaidOut; svg?: string }
  | { id: number; ok: false; failure: PagesFailure };

let engine: WasmModule | null = null;
const kept = new Map<string, PmdLayout>();

function keep(key: string, layout: PmdLayout): void {
  kept.delete(key);
  kept.set(key, layout);
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value as string);
}

export function handle(message: PagesRequest): PagesReply {
  const { id } = message;
  try {
    switch (message.kind) {
      case "init":
        engine = message.module;
        return { id, ok: true };
      case "layout": {
        if (!engine) return { id, ok: false, failure: "gone" };
        const prepared = prepareForLayout(message.text);
        if (!prepared.ok) return { id, ok: false, failure: "not-pmd" };
        const layout = new PmdLayout(engine, prepared.text);
        keep(message.key, layout);
        const { hadLayout, replacedImages } = prepared;
        return { id, ok: true, laidOut: { info: layout.info, hadLayout, replacedImages } };
      }
      case "page": {
        const layout = kept.get(message.key);
        if (!layout) return { id, ok: false, failure: "gone" };
        keep(message.key, layout);
        return { id, ok: true, svg: layout.page(message.index) };
      }
      case "drop":
        kept.delete(message.key);
        return { id, ok: true };
    }
  } catch (err) {
    if (err instanceof PmdEngineError) {
      // A trap leaves the instance in an unknown state: never draw from it again.
      if (message.kind !== "init" && err.kind === "trap") kept.delete(message.key);
      return { id, ok: false, failure: err.kind };
    }
    throw err;
  }
}

parentPort?.on("message", (message: PagesRequest) => {
  parentPort?.postMessage(handle(message));
});
