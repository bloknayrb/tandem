/**
 * Which raw runs a save keeps raw, judged against what the disk body reads as.
 *
 * The editor marks raw text alike, so touching raw runs merge into one, and
 * `[s]` `[t]` merged read as one link by reference, `[s][t]`, to `t`. The
 * editor is also not reloaded after a save that rewrote a reference (`[s]`
 * before a link is written `[s][]`), so the next save still holds the old
 * spelling. A run is therefore matched by what it reads as (its text and
 * target), never by its spelling, and a merged run is split back into pieces
 * that each read as a run the disk reads.
 */
import type { PhrasingContent } from "mdast";
import { matchBracket } from "../../../shared/pmd/inline-spans.js";
import { parseInlines, referenceOf } from "../../../shared/pmd/inlines.js";
import type { RefMap } from "../../../shared/pmd/refs.js";
import { parseBody } from "./blocks.js";

/** What the disk body read as: its definitions, and what its references read as. */
export interface DiskReads {
  refs: RefMap;
  readings: ReadonlySet<string>;
}

type HtmlRun = { type: "html"; value: string };

/** Past this a merged run is not split: the split tries every piece. */
const SPLIT_MAX = 400;

export function diskReads(body: string): DiskReads {
  const disk = parseBody(body);
  const readings = new Set<string>();
  const visit = (nodes: readonly unknown[]) => {
    for (const n of nodes) {
      const r = readingOf(n as HtmlRun);
      if (r !== undefined) readings.add(r);
      const kids = (n as { children?: unknown[] }).children;
      if (kids) visit(kids);
    }
  };
  visit(disk.blocks.map((b) => b.node));
  return { refs: disk.refs, readings };
}

/** A reference run's text and target (an image's too), or undefined for any other run. */
function readingOf(n: HtmlRun): string | undefined {
  const r = referenceOf(n);
  if (!r) return undefined;
  const open = n.value.startsWith("!") ? 1 : 0;
  const text = n.value.slice(open + 1, matchBracket(n.value, open));
  return [open ? "!" : "", text, r.url, r.title ?? ""].join("\u0000");
}

/**
 * The raw runs to write for an editor raw run, or null when it no longer
 * reads as raw runs (it is then written as text). With no disk reads (the
 * read-back, the disk side of matching) a run reading as raw runs is kept.
 */
export function keptRaw(value: string, refs: RefMap, before?: DiskReads): PhrasingContent[] | null {
  if (!before) return rawRunsOf(value, refs) ? [{ type: "html", value }] : null;
  const maps = [refs, before.refs];
  for (const m of maps) {
    const back = rawRunsOf(value, m);
    if (back?.every((n) => onDisk(n, before))) return [{ type: "html", value }];
  }
  return splitInto(value, maps, before)?.map((v) => ({ type: "html", value: v })) ?? null;
}

/** A run the disk reads: any run that is no reference, and a reference read the same. */
function onDisk(n: HtmlRun, before: DiskReads): boolean {
  const r = readingOf(n);
  return r === undefined || before.readings.has(r);
}

/** The raw runs this source reads back as, if it reads as raw runs alone that join to it. */
function rawRunsOf(value: string, refs: RefMap): HtmlRun[] | null {
  const back = parseInlines(value, refs).nodes;
  if (back.length === 0 || !back.every((n) => n.type === "html")) return null;
  const runs = back as HtmlRun[];
  return runs.map((n) => n.value).join("") === value ? runs : null;
}

/** `value` as pieces that each read alone as one run the disk reads, if it splits so. */
function splitInto(value: string, maps: RefMap[], before: DiskReads): string[] | null {
  if (value.length > SPLIT_MAX) return null;
  const one = (piece: string) =>
    maps.some((m) => {
      const back = rawRunsOf(piece, m);
      return back?.length === 1 && onDisk(back[0], before);
    });
  const best: (string[] | null)[] = [[]];
  for (let i = 0; i < value.length; i++) {
    const at = best[i];
    if (!at) continue;
    for (let j = i + 1; j <= value.length; j++) {
      if (!best[j] && one(value.slice(i, j))) best[j] = [...at, value.slice(i, j)];
    }
  }
  return best[value.length] ?? null;
}
