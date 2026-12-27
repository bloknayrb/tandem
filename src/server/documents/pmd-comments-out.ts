/**
 * Which of a document's comments go into its `.pmd` when the user saves it.
 *
 * Only what Claude may read goes in (ADR-027: a file is something Claude and
 * anyone it is sent to can open), and only while it is open: one resolved or
 * removed here comes out of the file again. The exception is the user's answer
 * under a comment that is the file's own: it is private from Claude in Tandem
 * and still goes in, since answering a colleague there is what it is for. The
 * question the user said yes to says so (`PmdCommentsBanner.svelte`).
 *
 * What Solo mode holds is neither written nor taken out until it is released.
 *
 * A comment of ours is known in the file by its id alone, made from its map
 * key: one a record here has, or one Tandem noted when it wrote it there
 * (`annotations/pmd-comment-store.ts`), whose record is gone, so it comes out.
 * Any other is someone else's comment, whatever it looks like, and comes in as
 * a private note. A copy of the file is one with none of ours in it.
 */
import { createHash } from "node:crypto";
import type * as Y from "yjs";
import { clientAttributionLabel } from "../../shared/client-attribution.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import {
  atMapKey,
  isInProgressMarker,
  isPrivateReplyMarker,
  sanitizeAnnotation,
} from "../../shared/sanitize.js";
import type { Annotation, AnnotationReply } from "../../shared/types.js";
import type { CommentChoice } from "../annotations/pmd-comment-store.js";
import { isClaudeFacing } from "../annotations/projection.js";
import type { CommentsOut, OutComment } from "../file-io/pmd/comments-out.js";
import { extractText } from "../mcp/document-model.js";
import { hideFromAI, readModeState } from "../mode.js";
import { rangeReader } from "../positions.js";
import { placeFinder } from "./pmd-save-spot.js";

/** The id a comment or answer of ours has in the file. */
export const ownCommentId = (key: string): string =>
  `tandem-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;

type Fate = "in" | "out" | "held";

/** One comment or answer, and what becomes of it in the file. */
interface Sorted {
  id: string;
  fate: Fate;
  annotation: Annotation;
  /** For an answer, the reply itself. */
  reply?: AnnotationReply;
  /** What an answer answers, as the file names it. */
  root?: string;
}

const isBlank = (s: unknown) => typeof s !== "string" || s.trim() === "";

/** Every comment and answer made here, roots before their answers. */
function sortComments(doc: Y.Doc): Sorted[] {
  const mode = readModeState();
  const threads = new Map<string, [string, AnnotationReply][]>();
  doc.getMap<AnnotationReply>(Y_MAP_ANNOTATION_REPLIES).forEach((r, key) => {
    if (!r || r.author === "import") return;
    const own = threads.get(r.annotationId);
    if (own) own.push([key, r]);
    else threads.set(r.annotationId, [[key, r]]);
  });

  const annotations: Annotation[] = [];
  doc.getMap<Annotation>(Y_MAP_ANNOTATIONS).forEach((value, key) => {
    if (value)
      annotations.push(
        atMapKey(
          key,
          sanitizeAnnotation(value, () => {}),
        ),
      );
  });
  annotations.sort((a, b) => a.timestamp - b.timestamp);

  const out: Sorted[] = [];
  for (const annotation of annotations) {
    // The file's own comment, which stays as its writer left it.
    const theirs = annotation.importSource?.commentId;
    const fate = theirs === undefined ? fateOf(annotation, mode) : "in";
    const root = theirs ?? ownCommentId(annotation.id);
    if (theirs === undefined) out.push({ id: root, fate, annotation });
    const replies = (threads.get(annotation.id) ?? []).sort(
      ([, a], [, b]) => a.timestamp - b.timestamp,
    );
    for (const [key, reply] of replies) {
      const own = replyFate(reply, mode, theirs !== undefined);
      out.push({
        id: ownCommentId(key),
        fate: fate === "in" || own === "out" ? own : fate,
        annotation,
        reply,
        root,
      });
    }
  }
  return out;
}

function fateOf(a: Annotation, mode: ReturnType<typeof readModeState>): Fate {
  const goes =
    a.type === "comment" &&
    a.author !== "import" &&
    isClaudeFacing(a) &&
    a.status === "pending" &&
    !(isBlank(a.content) && a.suggestedText === undefined);
  if (!goes) return "out";
  return hideFromAI(a, mode) ? "held" : "in";
}

function replyFate(
  r: AnnotationReply,
  mode: ReturnType<typeof readModeState>,
  toFileComment: boolean,
): Fate {
  const isOurs = r.author === "user" || r.author === "claude";
  if (
    !isOurs ||
    isInProgressMarker(r.inProgress) ||
    (isBlank(r.text) && r.suggestedText === undefined)
  )
    return "out";
  if (isPrivateReplyMarker(r.private)) return toFileComment && r.author === "user" ? "in" : "out";
  return hideFromAI(r, mode) ? "held" : "in";
}

export interface Outgoing {
  want: CommentsOut;
  /** Kept back by Solo mode. */
  held: number;
}

/**
 * What a save should do to the file's comments. After a no, none is put in and
 * what is there comes out.
 */
export function outgoingComments(doc: Y.Doc, { answer, name, ids }: CommentChoice): Outgoing {
  const all = sortComments(doc);
  const here = new Set(all.map((c) => c.id));
  const removed = ids.filter((id) => !here.has(id));
  if (answer === "out") return { want: { put: [], remove: [...here, ...removed] }, held: 0 };

  const text = extractText(doc);
  const finder = placeFinder(doc, text);
  const read = rangeReader(doc, text);
  const placeOf = (a: Annotation) => {
    // A damaged record has no range to refresh. It costs the place, not the save.
    if (!a.range) return undefined;
    const now = read(a);
    if (now.kind === "degraded" || now.kind === "failed") return undefined;
    return finder.placeOf(now.annotation.range.from, now.annotation.range.to);
  };
  const putting = ({ id, annotation, reply, root }: Sorted): OutComment => {
    const { author, timestamp, suggestedText, agentIdentity, clientAttribution } =
      reply ?? annotation;
    const agent = agentIdentity?.displayName ?? clientAttributionLabel(clientAttribution);
    return {
      id,
      writer: author === "user" ? name : (agent ?? "Claude"),
      date: dateOf(timestamp),
      text: reply?.text ?? annotation.content,
      ...(suggestedText === undefined ? {} : { suggestion: suggestedText }),
      ...(reply ? { root } : { place: placeOf(annotation) }),
    };
  };
  return {
    want: {
      put: goingIn(all).map(putting),
      remove: [...all.filter((c) => c.fate === "out").map((c) => c.id), ...removed],
    },
    held: all.filter((c) => c.fate === "held").length,
  };
}

const goingIn = (all: Sorted[]) => all.filter((c) => c.fate === "in");

/** How many comments a yes would put in the file. */
export const countOutgoing = (doc: Y.Doc): number => goingIn(sortComments(doc)).length;

/** May all these still go in? Asked right before the write, which came some time after the choice. */
export function mayStillGo(doc: Y.Doc, put: readonly OutComment[]): boolean {
  if (put.length === 0) return true;
  const now = new Set(goingIn(sortComments(doc)).map((c) => c.id));
  return put.every((c) => now.has(c.id));
}

function dateOf(timestamp: number): string | undefined {
  const d = new Date(timestamp);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().replace(/\.\d+Z$/, "Z");
}

/** The map keys of what was made here, by the id each has in the file. */
export function ownCommentKeys(doc: Y.Doc): Map<string, string> {
  const keys: string[] = [];
  doc.getMap<Annotation>(Y_MAP_ANNOTATIONS).forEach((value, key) => {
    if (!value) return;
    const a = atMapKey(
      key,
      sanitizeAnnotation(value, () => {}),
    );
    if (a.importSource?.commentId === undefined) keys.push(key);
  });
  doc.getMap<AnnotationReply>(Y_MAP_ANNOTATION_REPLIES).forEach((r, key) => {
    if (r && r.author !== "import") keys.push(key);
  });
  return new Map(keys.map((key) => [ownCommentId(key), key]));
}
