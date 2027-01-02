/**
 * Where each laid-out block is drawn on its pages, for the window to paper
 * over a block it shows only as a picture when moved text would be drawn over
 * it before the next layout (plan pmd-render/drawn-covers, Rev 7). Sent for
 * every block, the ones the window never pairs included (a struck item, a
 * note box), keyed by laid-out path (`pathKey`), as the window's collapsed ids
 * are.
 *
 * A box is the block's text, widened by its own rects (its ground, its border,
 * a task item's drawn box), and it carries the colour of the ground it stands
 * on, so a cover makes no hole in a shading. A page gets no box where the
 * ground cannot be told: its marks or pictures unread, a translucent ground,
 * a rect of another kind crossing the box's edge, or a picture or form field
 * under any part of it.
 */
import { pathKey } from "../../../shared/pmd/leaf-walk.js";
import { type BodyPaths, pathAt } from "./layout-hits.js";
import { pushAll } from "./push-all.js";
import type { RecordMark, RecordPage, RecordRun, RecordRuns } from "./record-runs.js";

/**
 * `[page, left, right, top, bottom, colour, groundLeft, groundRight,
 * groundTop, groundBottom]` in thousandths of a point: the box, its ground's
 * colour (`rrggbb`, or null for the page's paper) and the ground's bounds.
 */
export type DrawnBox = [
  page: number,
  left: number,
  right: number,
  top: number,
  bottom: number,
  colour: string | null,
  groundLeft: number,
  groundRight: number,
  groundTop: number,
  groundBottom: number,
];

/** How near a rect must come to the box to join it: 1 CSS px, in thousandths of a point. */
const TOUCH = 750;
/** How far past its text and the rects that hold it a block's own rects may reach: 3 pt. */
const REACH = 3000;

interface Box {
  l: number;
  r: number;
  t: number;
  b: number;
}

type Rect = Extract<RecordMark, { kind: "rect" }>;

/** The runs of one page by laid-out path key, each list marker with the run after it. */
function runsByKey(page: RecordPage, paths: BodyPaths): Map<string, RecordRun[]> {
  const out = new Map<string, RecordRun[]>();
  const markers: RecordRun[] = [];
  for (const run of page.runs) {
    if (run.words.length === 0) continue;
    if (run.block === -1) {
      markers.push(run);
      continue;
    }
    const k = run.block > 0 ? pathAt(paths, run.block) : -1;
    const key = k < 0 ? "" : pathKey(paths.paths[k]);
    const list = out.get(key) ?? [];
    pushAll(list, markers.splice(0));
    list.push(run);
    out.set(key, list);
  }
  return out;
}

function band(run: RecordRun): { t: number; b: number } {
  return { t: run.baseline - run.size, b: run.baseline + Math.ceil(run.size / 3) };
}

function inside(rect: Rect, run: RecordRun): boolean {
  // Its baseline and the middle of its letters, not the guessed depth below
  // the baseline, which a tight shading need not reach.
  const x = run.words[0].x;
  const middle = run.baseline - run.size / 2;
  return x >= rect.x && x <= rect.x + rect.w && middle >= rect.y && run.baseline <= rect.y + rect.h;
}

const boxOf = (m: Rect): Box => ({ l: m.x, r: m.x + m.w, t: m.y, b: m.y + m.h });

function union(a: Box, b: Box): Box {
  return {
    l: Math.min(a.l, b.l),
    r: Math.max(a.r, b.r),
    t: Math.min(a.t, b.t),
    b: Math.max(a.b, b.b),
  };
}

const within = (a: Box, b: Box): boolean => a.l >= b.l && a.r <= b.r && a.t >= b.t && a.b <= b.b;

const meets = (a: Box, b: Box, gap: number): boolean =>
  a.l <= b.r + gap && b.l <= a.r + gap && a.t <= b.b + gap && b.t <= a.b + gap;

/** Sharing some area, not just an edge. */
const overlaps = (a: Box, b: Box): boolean => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

const grow = (a: Box, by: number): Box => ({ l: a.l - by, r: a.r + by, t: a.t - by, b: a.b + by });

/** Where a run's last word ends, at most: 0.6 em a letter, and an em at least. */
function lineEnd(run: RecordRun): number {
  const w = run.words[run.words.length - 1];
  return w.x + Math.max(run.size, Math.ceil(0.6 * run.size * [...w.text].length));
}

/**
 * A block's text on one page: from its first word to the next block's run on
 * its lines, or to the column's right. The engine lays out one column; its
 * right is taken as the page's width less the page's leftmost run, or the
 * furthest any line reaches when that is further: margins need not be
 * equal, and a page may hold only indented runs (PR 3053 review 3,
 * finding 1). A line reaches its last word's end, guessed generously
 * (`wordEnd`): the record gives where a word starts, not its width.
 */
function textBox(mine: readonly RecordRun[], all: readonly RecordRun[], width: number): Box {
  const left = all.reduce((m, r) => Math.min(m, r.words[0].x), Number.POSITIVE_INFINITY);
  const reach = all.reduce((m, r) => Math.max(m, lineEnd(r)), 0);
  const column = Math.min(width, Math.max(width - left, reach));
  let box: Box | null = null;
  const own = new Set(mine);
  for (const run of mine) {
    const { t, b } = band(run);
    const last = run.words[run.words.length - 1].x;
    const next = all
      .filter((o) => !own.has(o) && o.words[0].x > last && band(o).t < b && band(o).b > t)
      .reduce((m, o) => Math.min(m, o.words[0].x), Number.POSITIVE_INFINITY);
    // To the next block's run on the line (a table's next cell), never past
    // it on a guess; else to the column, or past it to the guessed word end.
    const r = Number.isFinite(next)
      ? Math.max(last + run.size, next)
      : Math.min(width, Math.max(lineEnd(run), column));
    const line = { l: run.words[0].x, r, t, b };
    box = box ? union(box, line) : line;
  }
  return box as Box;
}

/** Which keys' runs each rect holds. */
function holders(rects: readonly Rect[], byKey: ReadonlyMap<string, RecordRun[]>): Set<string>[] {
  return rects.map((m) => {
    const keys = new Set<string>();
    for (const [key, runs] of byKey) if (runs.some((r) => inside(m, r))) keys.add(key);
    return keys;
  });
}

/**
 * The block's own rects: those that hold its runs and no other block's, then
 * any holding no other block's run that lies within its reach and touches one
 * already taken (a border, a task item's box).
 */
function ownRects(
  key: string,
  text: Box,
  marker: Box | null,
  rects: readonly Rect[],
  held: readonly Set<string>[],
) {
  const alone = (i: number) => [...held[i]].every((k) => k === key);
  const seeds = (i: number) =>
    alone(i) && (held[i].has(key) || (marker !== null && within(boxOf(rects[i]), marker)));
  const own = new Set(rects.flatMap((_, i) => (seeds(i) ? [i] : [])));
  const reach = grow(
    [...own].reduce((u, i) => union(u, boxOf(rects[i])), text),
    REACH,
  );
  const members = [text, ...[...own].map((i) => boxOf(rects[i]))];
  for (let added = true; added; ) {
    added = false;
    rects.forEach((m, i) => {
      const b = boxOf(m);
      if (own.has(i) || !alone(i) || !within(b, reach)) return;
      if (!members.some((x) => meets(x, b, TOUCH))) return;
      own.add(i);
      members.push(b);
      added = true;
    });
  }
  return { own, box: members.reduce(union) };
}

/**
 * Where a task item's box is drawn, as rects with no run (block-runs'
 * \`drawnMarker\`): wholly left of the first word, within three sizes of it and
 * within its first line's height.
 */
function markerZone(first: RecordRun | undefined): Box | null {
  if (!first) return null;
  const x = first.words[0].x;
  return {
    l: x - 3 * first.size,
    r: x,
    t: first.baseline - 1.5 * first.size,
    b: first.baseline + first.size / 3,
  };
}

/** 6 hex digits are opaque; 8 only when they end in `ff` (as page-strip's `fill`). */
function opaque(colour: string): string | null {
  if (colour.length === 6) return colour;
  return colour.endsWith("ff") ? colour.slice(0, 6) : null;
}

/**
 * The box less a sliver of no more than 1 px where another rect's top or
 * bottom edge cuts into it: a text line's depth below its baseline is a guess
 * (a third of its size), and the next block's shading may start inside it.
 */
function trimmed(box: Box, others: readonly Box[]): Box {
  const out = { ...box };
  for (const o of others) {
    if (within(out, o) || !overlaps(o, out)) continue;
    if (o.t > out.t && out.b - o.t <= TOUCH) out.b = o.t;
    else if (o.b < out.b && o.b - out.t <= TOUCH) out.t = o.b;
  }
  return out;
}

/**
 * The box widened by the rules and frames that hold no block's text and cross
 * it: a bordered box's sides, a table's grid. Null when so widened it would
 * reach another block's text, where the rect is not the block's own.
 */
function withRules(
  found: { own: Set<number>; box: Box },
  rects: readonly Rect[],
  held: readonly Set<string>[],
  others: () => Box[],
): { own: Set<number>; box: Box } | null {
  const own = new Set(found.own);
  let box = found.box;
  for (let added = true; added; ) {
    added = false;
    rects.forEach((m, i) => {
      const b = boxOf(m);
      if (own.has(i) || held[i].size > 0 || within(box, b) || !overlaps(b, box)) return;
      own.add(i);
      box = union(box, b);
      added = true;
    });
  }
  if (own.size === found.own.size) return found;
  // Another block's guessed depth below its last line may reach a rule taken
  // here by a sliver; that is not its text.
  const taken = [...own].filter((i) => !found.own.has(i)).map((i) => boxOf(rects[i]));
  return others().some((t) => overlaps(trimmed(t, taken), box)) ? null : { own, box };
}

/** What every block on one page is placed against, worked out once per page. */
interface PageFacts {
  p: RecordPage;
  byKey: Map<string, RecordRun[]>;
  rects: Rect[];
  held: Set<string>[];
  /** Each block's text box. */
  texts: Map<string, Box>;
  /** The page's pictures and form fields: a box touching one is not sent. */
  pictures: Box[];
  /** Each line of the runs no block holds (running heads, footers): one box a line, not one for all. */
  loose: Box[];
}

function factsOf(p: RecordPage, paths: BodyPaths): PageFacts | null {
  if (!p.marks || p.pictures === null) return null;
  const pictures = (p.pictures ?? []).map((m) => ({ l: m.x, r: m.x + m.w, t: m.y, b: m.y + m.h }));
  const byKey = runsByKey(p, paths);
  const rects = p.marks.filter((m): m is Rect => m.kind === "rect" && !m.comment);
  const all = p.runs.filter((r) => r.words.length > 0);
  const texts = new Map(
    [...byKey]
      .filter(([k]) => k !== "")
      .map(([k, runs]) => [k, textBox(runs, all, p.width)] as const),
  );
  const loose = (byKey.get("") ?? []).map((r) => textBox([r], all, p.width));
  return { p, byKey, rects, held: holders(rects, byKey), texts, loose, pictures };
}

/** The own rects' box less the slivers other rects cut into its guessed depth. */
function trimmedOwn(found: { own: Set<number>; box: Box }, rects: readonly Rect[]) {
  return {
    own: found.own,
    box: trimmed(found.box, rects.filter((_, i) => !found.own.has(i)).map(boxOf)),
  };
}

/**
 * The box's right edge brought back to a ground it stands in: a line's end is
 * a guess (`lineEnd`), and one past a shared band's right edge must not make
 * the band look as if it crossed the box (PR 3053 review 4, finding 1).
 */
function clippedRight(box: Box, others: readonly Box[]): Box {
  let r = box.r;
  for (const o of others)
    if (o.t <= box.t && o.b >= box.b && o.l <= box.l && o.r > box.l && o.r < r) r = o.r;
  return r === box.r ? box : { ...box, r };
}

/** The box on its ground, or null when the ground cannot be told. */
function placed(page: number, f: PageFacts, key: string): DrawnBox | null {
  const { p, rects, held } = f;
  const mine = f.byKey.get(key) ?? [];
  const text = f.texts.get(key) as Box;
  const first = mine.find((r) => r.block !== -1);
  // Trimmed before it is widened: a rule cutting into the guessed depth below
  // the last line is the next block's, not this one's (as-built review, finding 1).
  const seed = trimmedOwn(ownRects(key, text, markerZone(first), rects, held), rects);
  const others = () =>
    [...f.texts]
      .filter(([k]) => k !== key)
      .map(([, t]) => t)
      .concat(f.loose);
  const widened = withRules(seed, rects, held, others);
  if (!widened) return null;
  const found = trimmedOwn(widened, rects);
  const { own } = found;
  const box = clippedRight(found.box, rects.filter((_, i) => !own.has(i)).map(boxOf));
  // A cover is one flat colour: over a picture or a form field it would make
  // a hole (PR 3053 review, finding 3).
  if (f.pictures.some((pic) => overlaps(pic, box))) return null;
  let ground: { box: Box; colour: string | null } = {
    box: { l: 0, r: p.width, t: 0, b: p.height },
    colour: null,
  };
  for (const [i, m] of rects.entries()) {
    if (own.has(i)) continue;
    const b = boxOf(m);
    if (within(box, b)) {
      // Painted in record order: the last rect holding the box is its ground.
      const colour = opaque(m.colour);
      if (colour === null) return null;
      ground = { box: b, colour };
    } else if (overlaps(b, box)) {
      return null; // another block's ground, or a band, crosses its edge
    }
  }
  const g = ground.box;
  return [page, box.l, box.r, box.t, box.b, ground.colour, g.l, g.r, g.t, g.b];
}

/** Every laid-out block's drawn boxes, by path key, one per page it is drawn on. */
export function drawnExtents(read: RecordRuns, paths: BodyPaths): [string, DrawnBox[]][] {
  const out = new Map<string, DrawnBox[]>();
  read.pages.forEach((p, page) => {
    const facts = factsOf(p, paths);
    if (!facts) return;
    for (const key of facts.byKey.keys()) {
      if (key === "") continue;
      const box = placed(page, facts, key);
      if (box) out.set(key, [...(out.get(key) ?? []), box]);
    }
  });
  return [...out];
}
