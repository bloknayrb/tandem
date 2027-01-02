import { API_DOCUMENT_PICTURES } from "../../../shared/api-paths";
import {
  type FoundPicture,
  MAX_PICTURE_ADDRESS,
  MAX_PICTURE_TARGETS,
  type PictureAnswer,
  type PictureRefusal,
  type PictureTarget,
} from "../../../shared/note-pictures";
import { API_BASE } from "../../utils/fileUpload";

/**
 * What the pictures of one open document are, as the server answers
 * (`mcp/routes/note-pictures.ts`): their sizes, or why they can't be shown. The
 * bytes are `picture-shelf.ts`'s.
 *
 * Asked as the document is shown, when a new one is written (after a pause, as an
 * address is typed letter by letter), and again when the window gets the focus,
 * which is when a file may have changed.
 */

/** How long after a change a new address is asked about. */
const PAUSE_MS = 400;
/**
 * When what the server had no time for is asked for again, its bytes too. One is said to
 * be not loaded yet after that, and asked for now and then: a photo that is fetched from
 * the cloud can hold up the others for minutes.
 */
export const RETRY_MS = [1_000, 4_000, 15_000] as const;
const LATE_RETRY_MS = [60_000, 300_000] as const;
/** How often, at most, all are asked about because the window got the focus. */
const FOCUS_MS = 5_000;
/** The server takes a body of 100 KB. */
const MAX_BODY = 90_000;
/** The rest of a document's pictures are not asked about, and say so. */
export const MAX_PICTURES = 1_000;
/** Documents whose answers are kept, so that coming back to a tab moves nothing. */
const MAX_REMEMBERED = 20;

/** Tells a file as it was from every other, and from itself when it has changed. */
export const versionKey = ({ at, v }: FoundPicture) => `${v}:${at}`;

/** What no second try changes while the file stays as it is. */
const FINAL: readonly PictureRefusal[] = ["format", "unreadable", "too-large"];

const keyOf = (t: PictureTarget) => `${t.form}:${t.text}`;

type Answers = Map<string, PictureAnswer>;
const remembered = new Map<string, Answers>();

function answersOf(documentId: string): Answers {
  const answers: Answers = remembered.get(documentId) ?? new Map();
  remembered.delete(documentId);
  remembered.set(documentId, answers);
  for (const id of remembered.keys()) {
    if (remembered.size <= MAX_REMEMBERED) break;
    remembered.delete(id);
  }
  return answers;
}

/**
 * What is known of a picture of that document, the same object for as long as it
 * says the same. From the last time the document was shown, too.
 */
export const knownPicture = (
  documentId: string,
  target: PictureTarget,
): PictureAnswer | undefined => remembered.get(documentId)?.get(keyOf(target));

const live = new Map<string, NotePictures>();

/** The document may have another place now, and so other pictures beside it. */
export const recheckPictures = (documentId: string): void => live.get(documentId)?.recheck();

const isSame = (a: PictureAnswer | undefined, b: PictureAnswer) =>
  JSON.stringify(a) === JSON.stringify(b);

export class NotePictures {
  readonly #answers: Answers;
  #wants = new Map<string, PictureTarget>();
  #due = new Set<string>();
  /** Put off, and when each is due again. */
  #later = new Map<string, number>();
  /** Found, but not to be shown while it is that version. */
  #bad = new Map<string, PictureAnswer>();
  /** How often in a row the server had no time for it, or its file could not be had once found. */
  #late = new Map<string, number>();
  #lost = new Map<string, number>();
  #timers = new Map<"pause" | "later" | "focus", ReturnType<typeof setTimeout>>();
  #refreshed = Number.NEGATIVE_INFINITY;
  /** The next question is not to be answered from an earlier look at the folder. */
  #fresh = false;
  #asking: AbortController | null = null;
  #closed = false;

  constructor(
    private readonly documentId: string,
    private readonly onChange: () => void,
    /** Looks at the document again, which may be of another kind now. */
    private readonly onRecheck = () => {},
  ) {
    this.#answers = answersOf(documentId);
    live.set(documentId, this);
  }

  /** Every picture the document has now. */
  want(targets: readonly PictureTarget[]): void {
    const isFirst = this.#wants.size === 0;
    const wants = new Map<string, PictureTarget>();
    let isNews = false;
    for (const t of targets) {
      const key = keyOf(t);
      const isLong = t.text.length > MAX_PICTURE_ADDRESS;
      if (wants.has(key) || (!isLong && wants.size < MAX_PICTURES)) wants.set(key, t);
      // No disk has a path that long.
      else isNews = this.#leaveOut(key, isLong ? "missing" : "too-many") || isNews;
    }
    const fresh = [...wants.keys()].filter((k) => !this.#wants.has(k));
    this.#wants = wants;
    if (isNews) this.onChange();
    if (fresh.length === 0) return;
    for (const k of fresh) this.#due.add(k);
    this.#askAfter(isFirst ? 0 : PAUSE_MS);
  }

  /** Answers for one that is not asked about, unless an answer is there already. */
  #leaveOut(key: string, reason: PictureRefusal): boolean {
    if (this.#answers.has(key)) return false;
    this.#answers.set(key, { reason });
    return true;
  }

  /** Asks about all of them again: a file may have come, gone or changed. */
  refresh(): void {
    this.#refreshed = performance.now();
    this.#fresh = true;
    this.#late.clear();
    this.#lost.clear();
    for (const k of this.#wants.keys()) this.#due.add(k);
    this.#askAfter(0);
  }

  recheck(): void {
    this.onRecheck();
    this.refresh();
  }

  /** {@link refresh}, now or a little later: each time can go through the whole folder. */
  onFocus(): void {
    const wait = Math.max(0, this.#refreshed + FOCUS_MS - performance.now());
    this.#after("focus", wait, () => this.refresh());
  }

  /** One it found can't be shown after all: that is the answer, until there is a better one. */
  refuse(found: FoundPicture, reason: PictureRefusal): void {
    const version = versionKey(found);
    if (FINAL.includes(reason)) this.#bad.set(version, { reason });
    for (const [key, answer] of this.#answers) {
      if ("reason" in answer || versionKey(answer) !== version) continue;
      this.#answers.set(key, { reason });
      // Its bytes were asked for often enough already to wait longer now.
      if (reason === "later" && !this.#lost.has(key)) this.#lost.set(key, RETRY_MS.length);
      if (reason === "changed" || reason === "later") this.#putOff(key, this.#lost);
    }
    this.onChange();
  }

  close(): void {
    this.#closed = true;
    if (live.get(this.documentId) === this) live.delete(this.documentId);
    this.#asking?.abort();
    for (const timer of this.#timers.values()) clearTimeout(timer);
  }

  #after(what: "pause" | "later" | "focus", ms: number, run: () => void): void {
    if (this.#closed) return;
    clearTimeout(this.#timers.get(what));
    this.#timers.set(what, setTimeout(run, ms));
  }

  #askAfter(ms: number): void {
    this.#after("pause", ms, () => void this.#ask());
  }

  /** Waits for the first of those put off; each has its own time. */
  #awaitLater(): void {
    if (this.#later.size === 0) return;
    const first = Math.min(...this.#later.values());
    this.#after("later", Math.max(0, first - performance.now()), () => {
      const now = performance.now();
      for (const [key, at] of this.#later) {
        if (at > now) continue;
        this.#later.delete(key);
        this.#due.add(key);
      }
      this.#awaitLater();
      void this.#ask();
    });
  }

  /** Asks again later; false when it has been waited for long enough to say so. */
  #putOff(key: string, tries: Map<string, number>): boolean {
    const before = tries.get(key) ?? 0;
    tries.set(key, before + 1);
    const waits = [...RETRY_MS, ...LATE_RETRY_MS];
    this.#later.set(key, performance.now() + waits[Math.min(before, waits.length - 1)]);
    this.#awaitLater();
    return before < RETRY_MS.length;
  }

  /** What is due and still in the document, as many as one question holds. */
  #next(): PictureTarget[] {
    const next: PictureTarget[] = [];
    let size = 0;
    for (const key of this.#due) {
      const target = this.#wants.get(key);
      if (!target) {
        this.#due.delete(key);
        continue;
      }
      size += new TextEncoder().encode(JSON.stringify(target)).length + 1;
      if (next.length === MAX_PICTURE_TARGETS || (size > MAX_BODY && next.length > 0)) break;
      next.push(target);
    }
    return next;
  }

  async #ask(): Promise<void> {
    if (this.#asking || this.#closed) return;
    const asking = new AbortController();
    this.#asking = asking;
    for (let next = this.#next(); next.length > 0 && !this.#closed; next = this.#next()) {
      for (const t of next) this.#due.delete(keyOf(t));
      const fresh = this.#fresh;
      this.#fresh = false;
      const answers = await question(this.documentId, next, fresh, asking.signal);
      if (this.#closed) return;
      if (!answers && fresh) this.#fresh = true;
      const changed = next.map((t, i) => this.#take(keyOf(t), answers?.[i])).some(Boolean);
      if (changed) this.onChange();
    }
    this.#asking = null;
  }

  /** Whether `answer` is news. */
  #take(key: string, answer: PictureAnswer = { reason: "later" }): boolean {
    if ("reason" in answer && answer.reason === "later") {
      // What was known of it still stands.
      if (this.#putOff(key, this.#late) || this.#answers.has(key)) return false;
    } else this.#late.delete(key);
    const news = ("v" in answer && this.#bad.get(versionKey(answer))) || answer;
    if (isSame(this.#answers.get(key), news)) return false;
    this.#answers.set(key, news);
    return true;
  }
}

/** The server's answers, in order; null when there were none. */
async function question(
  documentId: string,
  targets: readonly PictureTarget[],
  fresh: boolean,
  signal: AbortSignal,
): Promise<PictureAnswer[] | null> {
  try {
    const res = await fetch(`${API_BASE}${API_DOCUMENT_PICTURES}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, targets, fresh }),
      signal,
    });
    const body: { data?: PictureAnswer[] } | null = await res.json();
    return body?.data ?? null;
  } catch {
    return null;
  }
}
