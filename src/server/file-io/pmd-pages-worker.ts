/**
 * Worker entry for `pmd-pages.ts`: lays `.pmd` files out into pages with the
 * layout engine (`pmd/layout-engine.ts`) and draws them one at a time.
 *
 * Unlike the parse worker it lives on between jobs, because a page is drawn
 * from a laid-out instance (about 2 ms a page) and a file's pages are asked for
 * as they scroll into view: laying the file out again for each would cost the
 * whole layout every time. It keeps the last `MAX_KEPT` laid-out files.
 *
 * It also lays out the text a save would write now (`live`), so the pages can
 * follow unsaved edits: the merge runs here, in the same job as the layout, and
 * never in the parse worker's queue, so it cannot hold up a save.
 *
 * Bundled as its own tsup entry, `dist/server/file-io/pmd-pages-worker.js`. It
 * imports the engine, the container reader and the save library and nothing
 * else: no server module with an import-time side effect, no log sink, no store
 * (`tests/server/file-io/md-parse-worker-graph.test.ts`). Its console goes to the
 * stream the parent pipes to stderr (stdout is reserved, Critical Rule 3).
 */

import { parentPort } from "node:worker_threads";
import type { Root } from "mdast";
import type { PageSize } from "../../shared/pmd/copy.js";
import type { SourceCheck } from "../../shared/pmd/source-check.js";
import {
  type BlockRun,
  type EditorBlocks,
  type LayoutRuns,
  type RunBlock,
  type RunsCause,
  runsOf,
} from "./pmd/block-runs.js";
import { countComments } from "./pmd/comments.js";
import {
  bodyText,
  getSection,
  type PmdContainer,
  parseContainer,
  serializeContainer,
  withSection,
} from "./pmd/container.js";
import type { DrawnBox } from "./pmd/drawn-extents.js";
import { PmdFileError, savePmd } from "./pmd/file.js";
import {
  carriesFonts,
  type FontAsset,
  type FontSource,
  type FontsOutcome,
  fontAssetSignature,
  fontSourceOf,
  rebuildFonts,
} from "./pmd/font-assets.js";
import type { FormAnswer } from "./pmd/form-answers.js";
import {
  PmdEngineError,
  PmdLayout,
  type PmdLayoutInfo,
  pagesKey,
  prepareForLayout,
  type WasmModule,
} from "./pmd/layout-engine.js";
import {
  type BodyPaths,
  bodyPaths,
  type HitRow,
  type PageRanges,
  pageHits,
  pageRanges,
  pathOfFileLine,
} from "./pmd/layout-hits.js";
import { finishCopy, readCopy } from "./pmd/new-file/job.js";
import type { CopyPicture, WrittenCopy } from "./pmd/new-file/write.js";
import { stripPage } from "./pmd/page-strip.js";
import { checkPdf } from "./pmd/pdf-check.js";
import { recordLayout } from "./pmd/record-layout.js";
import { PmdSaveError } from "./pmd/save-error.js";
import { StepClock } from "./pmd/slow-layout.js";
import { stoppersInBody, withBody } from "./pmd/source-check.js";

/** Laid-out files kept for drawing: each holds up to the module's memory cap. */
export const MAX_KEPT = 2;

export type PagesRequest =
  /** `fonts`: whether to read each layout's font assets (ADR-063 rule 7: off while dark). */
  | { id: number; kind: "init"; module: WasmModule; fonts?: boolean }
  | { id: number; kind: "layout"; key: string; text: string }
  | {
      id: number;
      kind: "live";
      /** The file on disk, and the editor's tree, as a save would merge them. */
      diskText: string;
      editedJson: string;
      kept?: readonly FormAnswer[];
      /** Appended to the text's hash to make its key (the module's own hash). */
      moduleTag: string;
      maxComments: number;
      maxBytes: number;
      /** Find each run's block, for clicks (off when the editor may not match the file). */
      hits: boolean;
      /**
       * Match the words to the editor's blocks (ADR-063 rule 3), kept under
       * `token`; sent only while runs are offered, and never with hits off.
       * `drop`: the same document's previous token, whose runs are now dead.
       */
      runs?: { token: string; editor: EditorBlocks; drop?: string };
    }
  /** Pages `from` to `from + count - 1` of the runs a live job kept under `token`. */
  | { id: number; kind: "runs"; token: string; key: string; from: number; count: number }
  | { id: number; kind: "page"; key: string; index: number }
  /** Page `index` drawn without the words of the blocks `without` names, from `token`'s runs (plan step 2). */
  | {
      id: number;
      kind: "page-without";
      key: string;
      token: string;
      index: number;
      without: number[];
    }
  | { id: number; kind: "drop"; key: string }
  /** The source view's text as the file's body: what first stops it from having pages. */
  | {
      id: number;
      kind: "check";
      diskText: string;
      body: string;
      kept: readonly FormAnswer[];
      maxBytes: number;
    }
  /** A kept layout's font assets (`pmd/font-assets.ts`); only the set's hash if it is `have`. */
  | { id: number; kind: "fonts-source"; key: string; have: string }
  /** Those assets rebuilt for the window, in a worker of its own (`pmd-fonts.ts`). */
  | { id: number; kind: "fonts"; assets: FontAsset[] }
  /** Record a saved file's layout (`pmd-record.ts`), in a worker of its own. */
  | { id: number; kind: "record"; module: WasmModule; text: string; maxBytes: number }
  /** The text a save would write now, as a PDF, checked (`pmd-pdf.ts`), in a worker of its own. */
  | {
      id: number;
      kind: "pdf";
      module: WasmModule;
      diskText: string;
      editedJson: string;
      kept?: readonly FormAnswer[];
      maxComments: number;
      maxBytes: number;
    }
  /** Read a Markdown document for a new `.pmd` (`pmd-new-file.ts`), in a worker of its own. */
  | { id: number; kind: "new-read"; markdown: string; name: string; maxDepth: number }
  /** Write the one read last, with its pictures; the same worker then lays it out. */
  | {
      id: number;
      kind: "new-write";
      pictures: CopyPicture[];
      pageSize: PageSize;
      maxBytes: number;
    };

export interface LaidOut {
  info: PmdLayoutInfo;
  hadLayout: boolean;
  replacedImages: number;
  /** The editor's top-level block kinds the laid-out body loads as ("?" matches any). */
  kinds: string[];
  /**
   * Each list, item and quote's child kinds by its path key (`BodyPaths.inner`,
   * capped: empty past the cap), so the window maps its leaves as `runsOf` does.
   */
  inner: [key: string, kinds: string[]][];
  /** The file carries at least one font, so "no font" means one style is missing. */
  carriesFonts: boolean;
  /** Clicks on these pages can find their block (`PageHits`). */
  hits: boolean;
  /** Each page's first and last block, when `hits` is on and the record reads cleanly. */
  ranges?: PageRanges;
  /**
   * Milliseconds the layout took: the live merge (when there is one), the
   * engine's layout and its record, measured here; not queueing, worker start
   * or font reading. Kept with the layout when it is reused. ADR-063 rule 7
   * offers editing on the page only under 1 s.
   */
  layoutMs: number;
}

/** Where the runs of words on one page stand, and the editor block each belongs to. */
export interface PageHits {
  /** `[baseline, firstX, lastX, path]`, `path` an index into `paths` (-1: none). */
  rows: HitRow[];
  paths: number[][];
}

export type PagesFailure =
  | "not-pmd"
  | "trap"
  | "too-large"
  | "bad-output"
  | "refused"
  | "gone"
  /** The edits cannot be merged into the file now (a save would refuse too). */
  | "cannot-merge"
  /** `record`: the file has a problem that a recorded layout may not have. */
  | "invalid"
  /** `pdf`: the PDF links to targets a PDF from Tandem may not carry (`links`). */
  | "links"
  /** `page-without`: an ordinal the token's runs do not hold. */
  | "unknown-block"
  /** `new-read`: the document nests deeper than Tandem reads. */
  | "too-deep"
  /** `new-write`: nothing in the document would show on a page. */
  | "empty";

export type PagesReply =
  | {
      id: number;
      ok: true;
      laidOut?: LaidOut;
      key?: string;
      svg?: string;
      hits?: PageHits;
      text?: string;
      pdf?: Uint8Array;
      source?: FontSource;
      fonts?: FontsOutcome;
      runs?: RunsAnswer;
      /** `page-without`: the ordinals removed from the page, or null when it is drawn whole. */
      removed?: number[] | null;
      /** `new-read`: the pictures the caller must fetch. */
      pictures?: string[];
      copy?: WrittenCopy;
      check?: SourceCheck;
    }
  | { id: number; ok: false; failure: PagesFailure; links?: string[] };

/** A live layout's runs for some pages (`GET /api/pmd/runs`): none when they could not be given. */
export interface RunsAnswer {
  faces: string[];
  blocks: RunBlock[];
  /** The asked pages' drawn boxes of every block, by laid-out path key (`LayoutRuns.drawn`). */
  drawn?: [string, DrawnBox[]][];
  /** Why `blocks` is empty for the whole layout: past the word cap, or anything else. */
  cause?: RunsCause;
}

interface KeptRuns {
  key: string;
  runs: LayoutRuns | null;
  /** Why `runs` is null. */
  cause?: RunsCause;
}

interface Kept {
  layout: PmdLayout;
  /** Its font assets, read with the layout's own parse; absent while fonts are not offered. */
  fonts?: FontSource;
  hits: HitRow[][] | null;
  paths: BodyPaths;
}

let engine: WasmModule | null = null;
let fontsWanted = false;
/** Layouts this worker has made, so a slow-layout line says whether it was the first (cold) one. */
/** Engine instances built (layouts and PDFs): the slow-layout line's count, 1 for a cold one. */
let enginesBuilt = 0;
const kept = new Map<string, Kept>();
/**
 * Live jobs' runs, by the token the route gave the job: never on `Kept`, which
 * is keyed by text alone and shared with disk layouts of the same text, so a
 * disk or another document's answer can never carry them (rule 1).
 */
const keptRuns = new Map<string, KeptRuns>();

function keep(key: string, layout: Kept): void {
  kept.delete(key);
  kept.set(key, layout);
  while (kept.size > MAX_KEPT) forget(kept.keys().next().value as string);
}

/** A layout dropped, with the runs matched to it. */
function forget(key: string): void {
  kept.delete(key);
  for (const [token, r] of keptRuns) if (r.key === key) keptRuns.delete(token);
}

/** Most live jobs' runs kept for one layout (two documents can hold the same text). */
export const MAX_RUN_TOKENS = 4;

/**
 * Up to `MAX_RUN_TOKENS` tokens per layout, the oldest of that text going
 * first, and all of them leave with their layout (`forget`), so the cap
 * follows `kept`. Never one per layout: two documents holding the same text
 * would knock out each other's runs and re-lay each other out forever.
 */
function keepRuns(token: string, entry: KeptRuns): void {
  keptRuns.delete(token);
  keptRuns.set(token, entry);
  const same = [...keptRuns].filter(([, r]) => r.key === entry.key);
  for (const [t] of same.slice(0, Math.max(0, same.length - MAX_RUN_TOKENS))) keptRuns.delete(t);
}

export function handle(message: PagesRequest): PagesReply {
  try {
    return dispatch(message);
  } catch (err) {
    return failed(message, err);
  }
}

function dispatch(message: PagesRequest): PagesReply {
  const { id } = message;
  switch (message.kind) {
    case "init":
      engine = message.module;
      fontsWanted = message.fonts === true;
      return { id, ok: true };
    case "layout":
    case "live":
    case "check":
      return layoutReply(id, message);
    case "page":
      return pageReply(id, message.key, message.index);
    case "page-without":
      return pageWithoutReply(id, message);
    case "drop":
      forget(message.key);
      return { id, ok: true };
    case "runs":
      return runsReply(id, message);
    case "record":
      return recordReply(id, message);
    case "pdf":
      return pdfReply(id, message);
    case "fonts-source":
      return sourceReply(id, message.key, message.have);
    case "fonts":
      return { id, ok: true, fonts: rebuildFonts(message.assets) };
    case "new-read":
    case "new-write":
      return copyReply(id, message);
  }
}

function failed(message: PagesRequest, err: unknown): PagesReply {
  const { id } = message;
  if (err instanceof PmdEngineError) {
    // A trap leaves the instance in an unknown state: never draw from it again.
    if (err.kind === "trap" && "key" in message) forget(message.key);
    return { id, ok: false, failure: err.kind };
  }
  // Anything else (a bad pointer from the module, a parse bug on a
  // stranger's file) costs this request, not the worker and every other
  // file's kept layout. The instance is in an unknown state, as after a trap.
  if ("key" in message) forget(message.key);
  console.error("[pmd-pages] request failed:", err instanceof Error ? err.name : "unknown");
  return { id, ok: false, failure: "bad-output" };
}

function layoutReply(
  id: number,
  message: Extract<PagesRequest, { kind: "layout" | "live" | "check" }>,
): PagesReply {
  if (!engine) return { id, ok: false, failure: "gone" };
  if (message.kind === "check") return checkReply(id, engine, message);
  return message.kind === "live"
    ? liveReply(id, engine, message)
    : layOutText(id, engine, message.key, message.text, true);
}

function liveReply(
  id: number,
  engine: WasmModule,
  message: Extract<PagesRequest, { kind: "live" }>,
): PagesReply {
  const clock = new StepClock(performance.now(), "live");
  const merged = merge(message);
  clock.mark("merge");
  if (typeof merged !== "object") {
    clock.logIfSlow(clock.total(), enginesBuilt, true);
    return { id, ok: false, failure: merged };
  }
  const key = pagesKey(merged.text, message.moduleTag);
  const hits = message.hits && !merged.reshaped;
  const want = hits ? message.runs : undefined;
  if (message.runs?.drop) keptRuns.delete(message.runs.drop);
  if (want) keptRuns.delete(want.token);
  clock.mark("key");
  const reply = layOutText(id, engine, key, merged.text, hits, want && matchRuns(want, key), clock);
  // The record could not be read for hits: the runs are known to be none.
  if (want && reply.ok && !keptRuns.has(want.token))
    keepRuns(want.token, { key, runs: null, cause: "refused" });
  return reply.ok ? { ...reply, key } : reply;
}

/** Nothing is kept: no page of this text is ever asked for. */
function checkReply(
  id: number,
  engine: WasmModule,
  message: Extract<PagesRequest, { kind: "check" }>,
): PagesReply {
  const text = withBody(message.diskText, message.body, message.kept);
  const prepared = text === null ? null : prepareForLayout(text);
  if (!prepared?.ok) return { id, ok: false, failure: "not-pmd" };
  if (Buffer.byteLength(prepared.text) > message.maxBytes) {
    return { id, ok: false, failure: "too-large" };
  }
  const { info } = new PmdLayout(engine, prepared.text);
  const check = {
    problems: info.pages === 0 ? stoppersInBody(prepared.container, info.problems) : [],
    carriesFonts: carriesFonts(prepared.container),
  };
  return { id, ok: true, check };
}

/** What `layOutText` calls with the record it read for hits, to match runs from the same read. */
type OnRecord = (record: string, paths: BodyPaths) => void;

function matchRuns(want: { token: string; editor: EditorBlocks }, key: string): OnRecord {
  return (record, paths) => {
    let runs: LayoutRuns | null = null;
    const why: { cause?: RunsCause } = {};
    try {
      runs = runsOf(record, paths, want.editor, undefined, why);
    } catch (err) {
      // A matcher bug costs the runs, never the layout (as hits).
      console.error("[pmd-pages] runs failed:", err instanceof Error ? err.name : "unknown");
      why.cause = "refused";
    }
    keepRuns(want.token, { key, runs, ...(runs ? {} : { cause: why.cause ?? "refused" }) });
  };
}

/** Some pages of the runs kept under a token, each block whole wherever it starts a run in range. */
function runsReply(id: number, message: Extract<PagesRequest, { kind: "runs" }>): PagesReply {
  const entry = keptRuns.get(message.token);
  const layout = kept.get(message.key);
  if (!entry || entry.key !== message.key || !layout) return { id, ok: false, failure: "gone" };
  keep(message.key, layout); // in use, as a page draw or a source read
  keptRuns.delete(message.token);
  keptRuns.set(message.token, entry);
  if (!entry.runs) {
    return { id, ok: true, runs: { faces: [], blocks: [], cause: entry.cause ?? "refused" } };
  }
  const { from, count } = message;
  const inRange = (r: BlockRun) => r.page >= from && r.page < from + count;
  const blocks = entry.runs.blocks
    .filter((b) => b.runs.some(inRange))
    // `firstWord` is the worker's own (step 2's glyph removal), never sent.
    .map(({ firstWord: _, ...b }) => b);
  const drawn = entry.runs.drawn.flatMap(([k, boxes]): [string, DrawnBox[]][] => {
    const here = boxes.filter((b) => b[0] >= from && b[0] < from + count);
    return here.length > 0 ? [[k, here]] : [];
  });
  return { id, ok: true, runs: { faces: entry.runs.faces, blocks, drawn } };
}

function recordReply(id: number, message: Extract<PagesRequest, { kind: "record" }>): PagesReply {
  const text = recordLayout(message.module, message.text);
  if (text === null) return { id, ok: false, failure: "invalid" };
  if (Buffer.byteLength(text) > message.maxBytes) return { id, ok: false, failure: "too-large" };
  return { id, ok: true, text };
}

function copyReply(
  id: number,
  message: Extract<PagesRequest, { kind: "new-read" | "new-write" }>,
): PagesReply {
  if (message.kind === "new-read") {
    const pictures = readCopy(message.markdown, message.name, message.maxDepth);
    return pictures ? { id, ok: true, pictures } : { id, ok: false, failure: "too-deep" };
  }
  let copy: WrittenCopy | null;
  try {
    copy = finishCopy(message.pictures, message.pageSize);
  } catch (err) {
    if (err instanceof PmdSaveError) return { id, ok: false, failure: "cannot-merge" };
    throw err;
  }
  if (!copy) return { id, ok: false, failure: "empty" };
  if (Buffer.byteLength(copy.text) > message.maxBytes)
    return { id, ok: false, failure: "too-large" };
  return { id, ok: true, copy };
}

/**
 * The PDF of the text a save would write now: laid out with no recorded layout, the file's comments left
 * out (they are not part of what is exported), and checked before it leaves.
 */
function pdfReply(id: number, message: Extract<PagesRequest, { kind: "pdf" }>): PagesReply {
  // The comments are left out of the PDF, so they are dropped before the merge:
  // the comment cap guards the remap a save does, which this text never needs.
  const disk = parseContainer(message.diskText);
  if (!disk.ok) return { id, ok: false, failure: "not-pmd" };
  const diskText = serializeContainer(withSection(disk.container, "comments", null));
  const merged = merge({ ...message, diskText });
  if (typeof merged !== "object") return { id, ok: false, failure: merged };
  const prepared = prepareForLayout(merged.text);
  if (!prepared.ok) return { id, ok: false, failure: "not-pmd" };
  const parsed = parseContainer(prepared.text);
  if (!parsed.ok) return { id, ok: false, failure: "not-pmd" };
  const text = serializeContainer(withSection(parsed.container, "comments", null));
  enginesBuilt += 1;
  const pdf = new PmdLayout(message.module, text).pdf();
  const checked = checkPdf(pdf);
  if (checked.ok) return { id, ok: true, pdf };
  if (checked.reason === "links") return { id, ok: false, failure: "links", links: checked.links };
  console.error(`[PMD] the PDF was refused: ${checkPdf.lastWhy}`);
  return { id, ok: false, failure: "bad-output" };
}

/** A kept layout's font assets, read when it was laid out: no parse here, so nothing to time out. */
function sourceReply(id: number, key: string, have: string): PagesReply {
  const entry = kept.get(key);
  if (!entry) return { id, ok: false, failure: "gone" };
  keep(key, entry); // in use: kept ahead of a layout no one has asked for since
  const read = entry.fonts ?? { ok: false, reason: "font-asset" };
  const same = read.ok && read.faceSet === have;
  return { id, ok: true, source: same ? { ok: true, faceSet: read.faceSet, same: true } : read };
}

/**
 * Plain JavaScript over the container the layout already parsed, no wasm: an
 * error here is the file's fonts refused, and never costs the layout.
 */
function readFonts(parsed: ReturnType<typeof parseContainer>): FontSource {
  if (!parsed.ok) return { ok: false, reason: "not-pmd" };
  // A live layout's fonts rarely change between edits: a text match skips the scan and hash.
  const sig = fontAssetSignature(parsed.container);
  const hit = fontsRead.get(sig);
  if (hit) {
    fontsRead.delete(sig);
    fontsRead.set(sig, hit);
    return hit;
  }
  const read = readFontsNow(parsed.container);
  fontsRead.set(sig, read);
  while (fontsRead.size > MAX_KEPT) fontsRead.delete(fontsRead.keys().next().value as string);
  return read;
}

/** The last few reads of a file's font assets, by the asset sections' text. */
const fontsRead = new Map<string, FontSource>();

function readFontsNow(container: PmdContainer): FontSource {
  try {
    return fontSourceOf(container);
  } catch (err) {
    console.error("[pmd-pages] fonts source failed:", err instanceof Error ? err.name : "unknown");
    return { ok: false, reason: "font-asset" };
  }
}

function pageReply(id: number, key: string, index: number): PagesReply {
  const entry = kept.get(key);
  if (!entry) return { id, ok: false, failure: "gone" };
  keep(key, entry);
  const svg = entry.layout.page(index);
  return { id, ok: true, svg, ...(entry.hits ? { hits: pageOf(entry, index) } : {}) };
}

/**
 * A kept layout's page without the words of the blocks `without` names, from
 * the runs kept under the request's own token, never another document's of
 * the same text (rule 1). An ordinal those runs do not hold is refused; one
 * with no run on this page is ignored. A page that cannot be stripped is
 * drawn whole (`removed: null`), never refused (`pmd/page-strip.ts`).
 */
function pageWithoutReply(
  id: number,
  message: Extract<PagesRequest, { kind: "page-without" }>,
): PagesReply {
  const { key, token, index } = message;
  const runs = keptRuns.get(token);
  const entry = kept.get(key);
  if (!runs || runs.key !== key || !entry) return { id, ok: false, failure: "gone" };
  keep(key, entry); // in use, as runsReply keeps it
  keptRuns.delete(token);
  keptRuns.set(token, runs);
  const svg = entry.layout.page(index);
  const hits = entry.hits ? { hits: pageOf(entry, index) } : {};
  // Runs that could not be read: the page whole, never a refusal of the list.
  if (!runs.runs) return { id, ok: true, svg, removed: null, ...hits };
  const byOrdinal = new Map(runs.runs.blocks.map((b) => [b.ordinal, b]));
  const left = new Map<number, number>();
  for (const o of message.without) {
    const block = byOrdinal.get(o);
    if (!block) return { id, ok: false, failure: "unknown-block" };
    block.runs.forEach((r, i) => {
      if (r.page === index) left.set(block.firstWord[i], o);
    });
  }
  const page = runs.runs.pages[index];
  if (!page) return { id, ok: true, svg, removed: null, ...hits };
  return { id, ok: true, ...stripPage(svg, page, left), ...hits };
}

function layOutText(
  id: number,
  engine: WasmModule,
  key: string,
  text: string,
  wantHits: boolean,
  onRecord?: OnRecord,
  clock = new StepClock(performance.now(), "disk"),
): PagesReply {
  try {
    return timedLayout(id, engine, key, text, wantHits, onRecord, clock);
  } catch (err) {
    // A slow layout that then fails is explained too (a trap after 1.3 s).
    clock.logIfSlow(clock.total(), enginesBuilt, true);
    throw err;
  }
}

function timedLayout(
  id: number,
  engine: WasmModule,
  key: string,
  text: string,
  wantHits: boolean,
  onRecord: OnRecord | undefined,
  clock: StepClock,
): PagesReply {
  const prepared = prepareForLayout(text);
  clock.mark("prepare");
  if (!prepared.ok) return { id, ok: false, failure: "not-pmd" };
  enginesBuilt += 1;
  const layout = new PmdLayout(engine, prepared.text);
  clock.mark("engine");
  const parsed = parseContainer(prepared.text);
  const paths = bodyPaths(parsed.ok ? bodyText(parsed.container) : "");
  clock.mark("parse");
  let hits: HitRow[][] | null = null;
  let ranges: PageRanges | null = null;
  // The mode's runs (and their strip check on every page, bounded by
  // DOC_STRIP_BUDGET) are read from the record here. The reply waits for them,
  // so rule 7's time counts them (PR 3006 review 3).
  if (wantHits) {
    try {
      const record = layout.record();
      clock.mark("record");
      hits = pageHits(record, paths);
      ranges = pageRanges(record, paths, layout.info.pages);
      clock.mark("hits");
      if (onRecord) {
        onRecord(record, paths);
        clock.mark("runs");
      }
    } catch (err) {
      // The pages still draw: clicks on them just find nothing.
      if (!(err instanceof PmdEngineError) || err.kind === "trap") throw err;
    }
  }
  const layoutMs = clock.total();
  clock.logIfSlow(layoutMs, enginesBuilt);
  keep(key, { layout, hits, paths, ...(fontsWanted ? { fonts: readFonts(parsed) } : {}) });
  const { hadLayout, replacedImages } = prepared;
  const laidOut = {
    info: wantHits && parsed.ok ? placed(layout.info, parsed.container, paths) : layout.info,
    carriesFonts: parsed.ok && carriesFonts(parsed.container),
    hadLayout,
    replacedImages,
    kinds: paths.kinds,
    inner: paths.inner.map(([k, kinds]) => [k, kinds] as [string, string[]]),
    hits: !!hits,
    ...(hits && ranges ? { ranges } : {}),
    layoutMs,
  };
  return { id, ok: true, laidOut };
}

/** `info` with the block each problem is in, so the window can show where it is. */
function placed(info: PmdLayoutInfo, c: PmdContainer, paths: BodyPaths): PmdLayoutInfo {
  const problems = info.problems.map((p) => {
    const path = pathOfFileLine(c, paths, p.line);
    return path ? { ...p, path } : p;
  });
  return { ...info, problems };
}

/** One page's rows, with only the paths they use. */
function pageOf(entry: Kept, index: number): PageHits {
  const rows = entry.hits?.[index] ?? [];
  const local = new Map<number, number>();
  const paths: number[][] = [];
  const out = rows.map(([b, x0, x1, p]): HitRow => {
    if (p < 0) return [b, x0, x1, -1];
    let at = local.get(p);
    if (at === undefined) {
      at = paths.length;
      local.set(p, at);
      paths.push(entry.paths.paths[p]);
    }
    return [b, x0, x1, at];
  });
  return { rows: out, paths };
}

/** The text a save would write now, or why there is none. */
function merge(
  message: Pick<
    Extract<PagesRequest, { kind: "live" }>,
    "diskText" | "editedJson" | "kept" | "maxComments" | "maxBytes"
  >,
): { text: string; reshaped: boolean } | PagesFailure {
  // The same cap the save job checks first (`md-parse-worker.ts`, `pmdSave`):
  // the remap's cost grows with comments × body.
  const parsed = parseContainer(message.diskText);
  if (!parsed.ok) return "not-pmd";
  const comments = getSection(parsed.container, "comments");
  if (comments && countComments(comments.lines, message.maxComments) > message.maxComments) {
    return "cannot-merge";
  }
  let saved: ReturnType<typeof savePmd>;
  try {
    saved = savePmd(
      message.diskText,
      JSON.parse(message.editedJson) as Root,
      undefined,
      message.kept,
    );
  } catch (err) {
    // Every refusal a save can give means the same here: there is no text to
    // lay out until the edits change.
    if (err instanceof PmdFileError || err instanceof PmdSaveError) return "cannot-merge";
    throw err;
  }
  if (Buffer.byteLength(saved.text) > message.maxBytes) return "too-large";
  return { text: saved.text, reshaped: saved.notices.some((n) => n.kind === "reshaped") };
}

parentPort?.on("message", (message: PagesRequest) => {
  parentPort?.postMessage(handle(message));
});
