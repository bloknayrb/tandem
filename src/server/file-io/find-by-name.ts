/**
 * Finding a note by its name, for a `[[link]]` the user follows.
 *
 * The document, and so the link, may be a stranger's or a model's. Its text
 * never reaches the filesystem: folders are listed, and their names compared
 * with it. No file is opened or read, no link is followed, hidden folders are
 * left out, and the home folder is never searched below its top. What is found
 * goes to Tandem's own window alone (`routes/find-note.ts`).
 *
 * All of it is asynchronous and bounded: the folder can be on a network drive
 * that has gone, where a call may never return.
 *
 * Nothing here is logged: the names are the user's.
 */
import { homedir } from "node:os";
import path from "node:path";
import { SUPPORTED_EXTENSIONS } from "../../shared/constants.js";
import type { FindNoteRefusal, FoundNotes, NoteMatch } from "../../shared/wikilink.js";
import { settlesWithin } from "../settles-within.js";
import { takeDiskSlot } from "./disk-slots.js";
import { fold, NameMatch, namesOf, prefer, readTarget, type Steps } from "./note-names.js";
import {
  type Folder,
  foldersFor,
  type WalkLimits,
  type WalkState,
  walkFolder,
} from "./notes-folder.js";
import { screenedRealPathAsync } from "./screened-real-path.js";

const MAX_MATCHES = 20;

export interface FindLimits extends WalkLimits {
  timeMs: number;
}

const LIMITS: FindLimits = { timeMs: 5_000, entries: 100_000, depth: 32 };

export interface FindRequest {
  /** The document the link is in. */
  filePath: string;
  target: string;
  signal?: AbortSignal;
  limits?: Partial<FindLimits>;
  home?: string;
}

export async function findByName(request: FindRequest): Promise<FoundNotes | FindNoteRefusal> {
  const wanted = readTarget(request.target);
  if ("reason" in wanted) return "outside";
  const dir = path.dirname(request.filePath);
  const release = takeDiskSlot(dir);
  if (!release) return "busy";
  const limits = { ...LIMITS, ...request.limits };
  const stop = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, stop.signal]) : stop.signal;
  const search = new Search(wanted, limits, signal);
  const done = search.run(dir, request.home ?? homedir()).finally(release);
  if (await settlesWithin(done, limits.timeMs)) return done;
  stop.abort();
  search.state.cut = true;
  return search.answer();
}

const opensHere = (name: string) => SUPPORTED_EXTENSIONS.has(path.extname(name).toLowerCase());

interface Found extends NoteMatch {
  /** Its folders and name from the folder searched, folded. */
  names: string[];
}

class Search {
  readonly state: WalkState = { cut: false, unread: false };
  #folder: Folder = { root: "", topOnly: false };
  #match: NameMatch;
  #found: Found[] = [];

  constructor(
    private readonly wanted: Steps,
    private readonly limits: FindLimits,
    private readonly signal: AbortSignal,
  ) {
    this.#match = new NameMatch(wanted, []);
  }

  async run(dir: string, home: string): Promise<FoundNotes | FindNoteRefusal> {
    const real = await screenedRealPathAsync(dir);
    const folders = real && (await foldersFor(real, home));
    if (!real || !folders) return "unreadable";
    this.#folder = { root: folders.names, topOnly: folders.topOnly };
    const match = new NameMatch(this.wanted, namesOf(path.relative(this.#folder.root, real)));
    if (match.outside) return "outside";
    this.#match = match;
    await walkFolder(
      this.#folder,
      this.limits,
      this.signal,
      this.state,
      (at) => this.#look(at),
      (name, depth) => !match.only || fold(name) === match.only[depth],
    );
    return this.answer();
  }

  #look(filePath: string): void {
    const file = this.wanted.names.at(-1) as string;
    const name = fold(path.basename(filePath));
    // `Plan` is Plan.md, and so is `Plan.v2` Plan.v2.md. A name with its ending is that file.
    if (name !== file && name !== `${file}.md`) return;
    const shown = path.relative(this.#folder.root, filePath);
    const names = namesOf(shown);
    if (!this.#match.fits(names.slice(0, -1))) return;
    this.#found.push({
      filePath,
      shown: shown.split(path.sep).join("/"),
      opens: opensHere(name),
      names,
    });
  }

  answer(): FoundNotes {
    const { root, topOnly } = this.#folder;
    // A file Tandem can't show counts only when there is no note to open.
    const found = this.#match.inOrder(prefer(this.#found, (f) => f.opens));
    return {
      matches: found
        .slice(0, MAX_MATCHES)
        .map(({ filePath, shown, opens }) => ({ filePath, shown, opens })),
      folder: path.basename(root) || root,
      topOnly,
      cut: this.state.cut,
      more: found.length > MAX_MATCHES,
      unread: this.state.unread,
    };
  }
}
