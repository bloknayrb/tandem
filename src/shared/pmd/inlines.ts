/**
 * PMD inline reader (SPEC 3.3): CommonMark 0.31.2's inlines, with inline
 * directives added. `inline-pieces.ts` reads the source in one pass; this makes
 * nodes of what it found. A link or an image by reference reads only when the
 * body defines its name (SPEC 3.1), so the caller passes the body's definitions;
 * one that names none is text.
 *
 * Output is mdast phrasing content in the shapes `mdastToYDoc` takes. Images,
 * links and images by reference, inline directives and HTML become `html`
 * nodes holding their exact source,
 * which Tandem stores as a raw run (ADR-042) and writes back byte for byte.
 *
 * Alongside the nodes it computes the passage text SPEC 2.4 defines for
 * comment quotes: markup removed, whitespace collapsed, a hard break as U+000A
 * and an image, form field or page reference as U+FFFC. HTML is markup, so it
 * adds nothing; a character written by name or number adds itself.
 */
import type { PhrasingContent } from "mdast";
import { type AttrBlock, attrId } from "./attrs.js";
import { type Closed, type Piece, type Run, readPieces } from "./inline-pieces.js";
import { NO_REFS, type RefDef, type RefMap } from "./refs.js";
import { absentMarkChar } from "./space.js";

export const OBJECT_CHAR = "\uFFFC";

/** Emphasis, struck text, links and directives nest this deep, from the outside (SPEC 5). */
const MAX_NESTING = 32;
const OBJECT_DIRECTIVES = new Set(["field", "check", "choice", "page"]);

export interface InlineResult {
  nodes: PhrasingContent[];
  /** SPEC 2.4 passage text, already normalized. */
  text: string;
  /** Offsets in the source where HTML starts (SPEC 4, `raw-html`). */
  html: number[];
  /** Normalized names of the definitions the links and images by reference here use. */
  refsUsed: string[];
  /** The ids of the inline directives here, in the text of others too. */
  ids: string[];
  /**
   * Everything read here: `text`, each link's and image's target and title,
   * each image's description, and what a directive's attributes say. A
   * definition's are there once for each use.
   */
  reads: string[];
}

/** What a link or an image by reference reads as: its definition's target and title. */
export interface ReferenceRead extends RefDef {
  image?: true;
  /** Its text or description, as written between its brackets. */
  written: string;
  /** A link's text, as read. */
  children?: PhrasingContent[];
}

/**
 * The raw runs that are links or images by reference, with what they read as.
 * The editor holds such a run as written (so its definition stays used); the
 * reading is kept here for the tests and for a renderer that asks for it.
 */
const referenceRuns = new WeakMap<PhrasingContent, ReferenceRead>();

export function referenceOf(node: unknown): ReferenceRead | undefined {
  return referenceRuns.get(node as PhrasingContent);
}

/** Raw runs that are or hold a link: one with blank text (`[](u)`), an image whose description holds one. */
const linkRuns = new WeakSet<PhrasingContent>();

/**
 * Does raw source, read with these definitions, hold a link: a link by
 * reference, or a raw run that is or holds a link? Inside another link it
 * would be the link, and the outer one text (SPEC 3.3).
 */
export function readsAsLink(source: string, refs: RefMap): boolean {
  return parseInlines(source, refs).nodes.some((n) => linkRuns.has(n));
}

/** Something that has started: what it holds so far. */
interface Level {
  nodes: PhrasingContent[];
  /** Its passage text, not yet normalized. */
  text: string;
  /** Where it starts, and where what it holds does. */
  at: number;
  from: number;
  /** How many links had come when it started. */
  links: number;
}

/** Makes the nodes, from the first piece to the last. */
class Tree {
  readonly top: Level = { nodes: [], text: "", at: 0, from: 0, links: 0 };
  readonly html: number[] = [];
  readonly used = new Set<string>();
  readonly ids: string[] = [];
  readonly reads: string[] = [];
  private readonly levels: Level[] = [this.top];
  /** How many have started that count for the limit. The ones past it are text, and no level. */
  private depth = 0;
  private links = 0;
  /** The images open here. In one nothing is a level: all is the text of the outermost. */
  private images = 0;
  private alt = "";

  constructor(
    private readonly s: string,
    private readonly mark: string,
  ) {}

  add(piece: Piece): void {
    switch (piece.kind) {
      case "text":
        return this.text(piece.value);
      case "open":
        return this.text(this.s.slice(piece.at, piece.end));
      case "run":
        return this.run(piece.run);
      case "start":
        return this.start(piece);
      case "end":
        return this.end(piece);
      case "html":
        this.html.push(piece.at);
        break;
      case "directive":
        this.directive(piece);
        break;
    }
    if (this.images > 0) this.alt += this.altOf(piece);
    else this.leaf(piece);
  }

  /** What a piece that holds nothing adds to an image's description. */
  private altOf(piece: Piece): string {
    if (piece.kind === "code") return piece.value;
    if (piece.kind === "html") return this.s.slice(piece.at, piece.end);
    return piece.kind === "break" ? " " : "";
  }

  private leaf(piece: Piece): void {
    if (piece.kind === "code") {
      this.node({ type: "inlineCode", value: piece.value }, piece.value);
    } else if (piece.kind === "break" && piece.hard) this.node({ type: "break" }, this.mark);
    else if (piece.kind === "break") this.text("\n");
    else this.node({ type: "html", value: this.s.slice(piece.at, piece.end) }, objectText(piece));
  }

  private node(node: PhrasingContent, text: string): void {
    const level = this.levels[this.levels.length - 1];
    level.nodes.push(node);
    level.text += text;
  }

  private text(value: string): void {
    if (this.images > 0) {
      this.alt += value;
      return;
    }
    const level = this.levels[this.levels.length - 1];
    const last = level.nodes[level.nodes.length - 1];
    if (last?.type === "text") {
      last.value += value;
      level.text += value;
    } else if (value !== "") this.node({ type: "text", value }, value);
  }

  private run(run: Run): void {
    for (const marks of run.ends) {
      const type = run.ch === "~" ? "delete" : marks === 2 ? "strong" : "emphasis";
      this.leave(run.ch.repeat(marks), (level) => {
        this.node({ type, children: level.nodes } as PhrasingContent, level.text);
      });
    }
    this.text(run.ch.repeat(run.left));
    for (const marks of [...run.starts].reverse()) this.enter(run.ch.repeat(marks), 0, 0);
  }

  private start({ at, end, image }: Piece & { kind: "start" }): void {
    // An image counts for no depth, and everything in it is its description.
    if (!image) return this.enter(this.s.slice(at, end), at, end);
    if (this.images === 0) this.level(at, end);
    this.images++;
  }

  private level(at: number, from: number): void {
    this.levels.push({ nodes: [], text: "", at, from, links: this.links });
  }

  private enter(written: string, at: number, from: number): void {
    this.depth++;
    if (this.depth > MAX_NESTING) this.text(written);
    else if (this.images === 0) this.level(at, from);
  }

  /** End what started last, written `written`; `make` makes it of what it holds. */
  private leave(written: string, make: (level: Level) => void): void {
    if (this.depth > MAX_NESTING) this.text(written);
    else if (this.images === 0) make(this.levels.pop() as Level);
    this.depth--;
  }

  private end(piece: Piece & { kind: "end" }): void {
    const { closed } = piece;
    if (closed.type === "image") return this.endImage(piece, closed);
    const counts = this.depth <= MAX_NESTING;
    if (closed.type === "link" && counts) {
      this.links++;
      // One that nests too deep is text, and names nothing.
      if (closed.goal.ref !== null) this.used.add(closed.goal.ref);
    }
    this.leave(this.s.slice(piece.at, piece.end), (level) => {
      if (closed.type === "link") this.link(level, piece, closed.goal);
      else {
        this.directive(closed);
        this.raw(level, piece.end, objectText(closed) || level.text);
      }
    });
  }

  private endImage(piece: Piece & { kind: "end" }, { goal }: Closed & { type: "image" }): void {
    if (goal.ref !== null) this.used.add(goal.ref);
    this.images--;
    if (this.images > 0) return;
    const level = this.levels.pop() as Level;
    this.reads.push(this.alt, goal.url, goal.title ?? "");
    this.alt = "";
    const node = this.raw(level, piece.end, OBJECT_CHAR);
    if (goal.ref !== null) {
      const written = this.s.slice(level.from, piece.at);
      referenceRuns.set(node, { url: goal.url, title: goal.title, image: true, written });
    }
  }

  private link(level: Level, piece: Piece, goal: (Closed & { type: "link" })["goal"]): void {
    const { url, title, ref } = goal;
    this.reads.push(url, title ?? "");
    const children = level.nodes;
    // A link with no visible text has nothing for the editor's link mark to sit
    // on, so the editor would lose it: it is carried as a raw run instead. One by
    // reference is carried as written, so the name stays and its definition
    // stays used.
    const blank = children.every((n) => n.type === "text" && n.value.trim() === "");
    if (ref === null && !blank) {
      this.node({ type: "link", url, title, children: children as never }, level.text);
      return;
    }
    const node = this.raw(level, piece.end, level.text);
    const written = this.s.slice(level.from, piece.at);
    if (ref !== null) referenceRuns.set(node, { url, title, written, children });
  }

  /** Keep `level` and what it holds as written. */
  private raw(level: Level, end: number, text: string): PhrasingContent {
    const node: PhrasingContent = { type: "html", value: this.s.slice(level.at, end) };
    if (this.links > level.links) linkRuns.add(node);
    this.node(node, text);
    return node;
  }

  private directive({ attrs }: { attrs: AttrBlock | null }): void {
    // In an image's description it is not there at all.
    if (!attrs || this.images > 0) return;
    const id = attrId(attrs);
    if (id !== undefined) this.ids.push(id);
    for (const { kind, value } of attrs.items) if (kind === "pair") this.reads.push(value);
  }
}

/** What a field or a page reference is in the passage text. */
const objectText = (x: object): string =>
  "name" in x && OBJECT_DIRECTIVES.has(x.name as string) ? OBJECT_CHAR : "";

/** SPEC 2.4 text normalization: collapse whitespace, hard break (`mark`) → U+000A. */
function normalizePassageText(raw: string, mark: string): string {
  return raw
    .replace(/[ \t\n]+/g, " ")
    .split(mark)
    .map((part, k, all) => {
      let p = part;
      if (k > 0 && p.startsWith(" ")) p = p.slice(1);
      if (k < all.length - 1 && p.endsWith(" ")) p = p.slice(0, -1);
      return p;
    })
    .join(mark)
    .replace(/^[ \t\n]+|[ \t\n]+$/g, "")
    .split(mark)
    .join("\n");
}

/**
 * Parse a run of PMD inline source (lines joined by `\n`). `refs`: the
 * definitions of the body it is in, for links and images by reference.
 */
export function parseInlines(source: string, refs: RefMap = NO_REFS): InlineResult {
  // Stands for a hard break in passage text until normalization makes it a
  // line feed. The source holds none, or a literal one would read as a break.
  const mark = absentMarkChar(source) ?? "\u0000";
  const tree = new Tree(source, mark);
  for (const piece of readPieces(source, refs).pieces) tree.add(piece);
  const { nodes, text: raw } = tree.top;
  const text = normalizePassageText(raw, mark);
  tree.reads.push(text);
  const { html, used, ids, reads } = tree;
  return { nodes, text, html, refsUsed: [...used], ids, reads };
}
