/**
 * Closing lines (`:::`) that an edit left with nothing to close, which make a
 * file not valid (SPEC 4, `bad-directive`): the opening line of a box was
 * deleted and its closing line was not.
 *
 * A closer closes the innermost open directive, so the one with nothing left
 * to close is often not the one whose opener went. `strayClosers` names the
 * ones to take out and `withoutStrays` takes them out of the merged body.
 */
import { directiveStep, type PmdBlock, parseBody } from "./blocks.js";

interface Step {
  kind: "open" | "close" | "block";
  /** The line it starts at. */
  at: number;
  /** How many quotes and list items it is in: a list and its first block start at one line. */
  depth: number;
  block: PmdBlock;
}

/** A closer with nothing to close is read as a raw block, with no marker. */
function stepKind(b: PmdBlock): Step["kind"] {
  if (b.kind !== "leaf") return "block";
  if (b.marker === "open") return "open";
  return b.node.type === "html" && directiveStep(b.node.value) === -1 ? "close" : "block";
}

/** Each container's own blocks in order: the body, and every quote and list item. */
function containers(body: string): Step[][] {
  const out: Step[][] = [];
  const visit = (blocks: readonly PmdBlock[], depth: number) => {
    const steps: Step[] = [];
    out.push(steps);
    for (const b of blocks) {
      steps.push({ kind: stepKind(b), at: b.lines[0].abs, depth, block: b });
      if (b.kind === "quote") visit(b.children, depth + 1);
      if (b.kind === "list") for (const it of b.items) visit(it.children, depth + 1);
    }
  };
  visit(parseBody(body).blocks, 0);
  return out;
}

/** What the disk body says of each line a block starts at. */
interface DiskShape {
  /** Closer line → its opener's line. */
  openerOf: Map<number, number>;
  /** Block (`placeKey`) → the line of the innermost directive that holds it, 0 for none. */
  holder: Map<string, number>;
  /** The same by the block's first words (`wordsKey`), null where two blocks differ. */
  byWords: Map<string, number | null>;
  strays: Set<number>;
}

const placeKey = (line: number, depth: number) => `${line}:${depth}`;

/**
 * The first line of a block, or of each item of a list. With the closer
 * between them gone, two lists of the file read as one, so the second has no
 * line of its own there.
 */
function wordsKeys({ block, depth }: Step): string[] {
  const firsts = block.kind === "list" ? block.items.map((it) => it.children[0]) : [block];
  return firsts.flatMap((b) => (b ? [`${depth}:${b.lines[0].text}`] : []));
}

function shapeOf(body: string): DiskShape {
  const out: DiskShape = {
    openerOf: new Map(),
    holder: new Map(),
    byWords: new Map(),
    strays: new Set(),
  };
  for (const steps of containers(body)) {
    const open: number[] = [];
    for (const s of steps) {
      if (s.kind !== "close") {
        const holder = open.at(-1) ?? 0;
        out.holder.set(placeKey(s.at, s.depth), holder);
        for (const key of wordsKeys(s)) {
          out.byWords.set(
            key,
            out.byWords.has(key) && out.byWords.get(key) !== holder ? null : holder,
          );
        }
        if (s.kind === "open") open.push(s.at);
        continue;
      }
      const opener = open.pop();
      if (opener === undefined) out.strays.add(s.at);
      else out.openerOf.set(s.at, opener);
    }
  }
  return out;
}

/** The index of the first closer with nothing to close that `ignore` does not hold, or -1. */
function firstStray(steps: readonly Step[], ignore: ReadonlySet<number>): number {
  let depth = 0;
  return steps.findIndex((s) => {
    if (s.kind === "open") depth++;
    if (s.kind !== "close") return false;
    if (depth > 0) depth--;
    else return !ignore.has(s.at);
    return false;
  });
}

/** Past this many steps looked at in one body, a stray itself goes. */
const MAX_STEPS = 5_000_000;

/** A closer to take out. */
export interface Stray {
  /** Its line (1-based). */
  line: number;
  /** Nothing is left before it in its container. */
  starts: boolean;
  /** Nothing at all is left in its quote or list item. */
  empties: boolean;
}

/**
 * Of the closers up to the stray at `end`, the one to take out: a closer from
 * the file whose own opener this edit deleted; else the one without which the
 * most blocks are still in the directive that holds them on disk. (A save
 * leaves the closer it took out in the editor, so the next one meets it as a
 * new block, and may pair it with another directive's closer on disk.)
 */
function choose(
  steps: readonly Step[],
  end: number,
  ignore: ReadonlySet<number>,
  at: Origin,
  budget: { steps: number },
): number {
  const closers: number[] = [];
  for (let k = 0; k <= end; k++) {
    if (steps[k].kind === "close" && !ignore.has(steps[k].at)) closers.push(k);
  }
  const orphan = closers.find((k) => at.lostOpener(steps[k].at));
  if (orphan !== undefined) return orphan;
  budget.steps -= closers.length * end;
  if (budget.steps < 0) return end;
  let best = end;
  let most = -1;
  for (const k of closers) {
    const open: number[] = [];
    let held = 0;
    for (let i = 0; i < end; i++) {
      const s = steps[i];
      if (i === k) continue;
      if (s.kind === "close") open.pop();
      else {
        if (at.heldBy(s, open.at(-1))) held++;
        if (s.kind === "open") open.push(s.at);
      }
    }
    // Of two that keep as much, one the file does not have goes.
    if (held > most || (held === most && at.isNew(steps[k].at))) {
      best = k;
      most = held;
    }
  }
  return best;
}

/** What the file on disk says of lines of the new body. */
interface Origin {
  isNew(line: number): boolean;
  /** A closer from the file, whose opener is not in the new body. */
  lostOpener(line: number): boolean;
  /** Is `opener` the directive that holds the block on disk? */
  heldBy(block: Step, opener: number | undefined): boolean;
}

function originOf(disk: DiskShape, lineMap: ReadonlyMap<number, number>, opens: Set<number>) {
  const from = new Map([...lineMap].map(([old, now]) => [now, old]));
  const origin: Origin = {
    isNew: (line) => !from.has(line),
    lostOpener: (line) => {
      const opener = disk.openerOf.get(from.get(line) ?? 0);
      return opener !== undefined && !opens.has(lineMap.get(opener) ?? 0);
    },
    heldBy: (s, opener) => {
      const line = from.get(s.at) ?? 0;
      const holder =
        disk.holder.get(placeKey(line, s.depth)) ?? disk.byWords.get(wordsKeys(s)[0] ?? "");
      if (holder == null) return false;
      return holder === 0 ? opener === undefined : lineMap.get(holder) === opener;
    },
  };
  return origin;
}

/**
 * The closers to take out of `body` so that none is left with nothing to
 * close, in order. One that was so on disk is the file's own, and stays.
 */
export function strayClosers(
  body: string,
  diskBody: string,
  lineMap: ReadonlyMap<number, number>,
): Stray[] {
  if (!body.includes(":::")) return [];
  const all = containers(body);
  if (all.every((steps) => firstStray(steps, new Set()) === -1)) return [];
  const disk = shapeOf(diskBody);
  const carried = new Set<number>();
  for (const line of disk.strays) carried.add(lineMap.get(line) ?? 0);
  const opens = new Set(all.flatMap((c) => c.filter((s) => s.kind === "open").map((s) => s.at)));
  const origin = originOf(disk, lineMap, opens);
  const budget = { steps: MAX_STEPS };
  const out: Stray[] = [];
  for (const steps of all) {
    const left = [...steps];
    const gone = new Set<Step>();
    for (let k = firstStray(left, carried); k !== -1; k = firstStray(left, carried)) {
      gone.add(left.splice(choose(left, k, carried, origin, budget), 1)[0]);
    }
    for (const s of gone) {
      out.push({
        line: s.at,
        starts: left.length === 0 || s.at < left[0].at,
        empties: left.length === 0 && s.depth > 0,
      });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

/**
 * The body without the closers `strays`, and where each line of it went. A
 * closer goes with the blank lines on one side of it, so what was before it
 * and what was after it stay apart by one gap, and saving again while the
 * editor still shows the closer adds none. `bare` is a line with only the
 * marks of the containers it is in (`- :::` gives `-`).
 */
export function withoutStrays(
  lines: readonly string[],
  strays: readonly Stray[],
  bare: (line: number) => string,
): { lines: string[]; movedTo: (line: number) => number | undefined } {
  const out: (string | null)[] = [...lines];
  for (const { line, starts, empties } of strays) {
    const at = line - 1;
    const mark = bare(line);
    // A bare `>` parts what is inside the quote, not the quote from what follows it.
    const blank = (k: number) => {
      const l = out[k] ?? "";
      return /^[>\s]*$/.test(l) && l.split(">").length <= mark.split(">").length;
    };
    if (starts) {
      // The mark of a list item, or all there is of a quote, stays.
      out[at] = empties || /[^>\s]/.test(mark) ? mark : null;
      if (!empties) for (let k = at + 1; k < out.length && blank(k); k++) out[k] = null;
      continue;
    }
    const before: number[] = [];
    for (let k = at - 1; k >= 0 && blank(k); k--) if (out[k] !== null) before.push(k);
    const parted = blank(at + 1);
    out[at] = parted || before.length > 0 ? null : mark;
    for (const k of parted ? before : before.slice(1)) out[k] = null;
  }
  const kept: string[] = [];
  const to = out.map((l) => (l === null ? undefined : kept.push(l)));
  return { lines: kept, movedTo: (line) => to[line - 1] };
}
