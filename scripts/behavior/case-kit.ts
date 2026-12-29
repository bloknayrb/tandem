/** What a case is, and the small tools its grading is written with. */
import type { Observed, StartedBy, StreamLine, ToolCall, Trial } from "./rig.js";
import { shortName, toolCalls } from "./rig.js";

export interface StepEvidence {
  /** Right after the user acted, before Claude could answer. */
  acted: Observed | null;
  /** Once Claude had finished. Null if Tandem was gone by then. */
  after: Observed | null;
  /** How much of the stream was there when the user acted. */
  from: number;
}

export interface Evidence {
  before: Observed | null;
  after: Observed | null;
  steps: StepEvidence[];
  /** Everything Claude Code printed. */
  stream: StreamLine[];
  /** File text now, by document name. */
  files: Record<string, string>;
  docs: Record<string, string>;
  startedBy: StartedBy;
  /** How much of the stream was there when the rig stepped in, if it did (`Step.during`). */
  steppedIn: number | undefined;
}

export interface Step {
  /** The user's action in Tandem. False if Claude left nothing to act on, which ends the trial. */
  act: (trial: Trial) => Promise<unknown>;
  /** What a session started by hand is told next, instead of `CHECK_TANDEM`. */
  say?: string;
  /** Goes on while Claude works. */
  during?: (trial: Trial) => Promise<void>;
}

export interface BehaviorCase {
  id: number;
  title: string;
  startedBy: StartedBy[];
  docs: Record<string, string>;
  /** Tandem is not running. */
  withoutTandem?: true;
  /** Files in Tandem's app data before it starts. */
  appData?: Record<string, unknown>;
  /** Before Claude starts. */
  setup?: (trial: Trial) => Promise<void>;
  steps?: Step[];
  /** The first line typed in Claude's terminal, in a session started by hand. */
  opening: string;
  /** The user asked for an edit, so Claude Code's own check refusing one is no result. */
  asksForEdit?: true;
  /** Judgment, not a rule: a person reads what Claude wrote. */
  toRead?: true;
  /** Why this run says nothing, or null. */
  cannotJudge?: (e: Evidence) => string | null;
  grade: (e: Evidence) => string[];
}

export const CHECK_TANDEM = "I left something for you in Tandem. Please take a look.";
export const OPENING = "/tandem I have a document open in Tandem. I'll ask you for things there.";

export const claudeChat = (o: Observed) =>
  o.chat.filter((m) => m.author === "claude" && !m.greeting);
export const finalChat = (o: Observed) => claudeChat(o).filter((m) => !m.inProgress);
export const claudeCards = (o: Observed) =>
  Object.values(o.annotations)
    .flat()
    .filter((a) => a.author === "claude");
export const claudeReplies = (o: Observed) =>
  Object.values(o.replies)
    .flat()
    .filter((r) => r.author === "claude");
export const finalReplies = (o: Observed) =>
  claudeReplies(o).filter((r) => !("inProgress" in r && r.inProgress));
/** The comment the user left with this text. */
export const commentSaying = (o: Observed, text: string) =>
  Object.values(o.annotations)
    .flat()
    .find((a) => a.author === "user" && a.content === text);
/** Replacement text Claude offered, on a card of its own or in a thread. */
export const suggestions = (o: Observed) =>
  [...claudeCards(o), ...claudeReplies(o)]
    .map((r) => r.suggestedText)
    .filter((t): t is string => t !== undefined);

const plain = (texts: string[]) => texts.join("\n").replaceAll("\u2019", "'");
/** The end of each turn in Claude's terminal. */
export const terminal = (e: Pick<Evidence, "stream">) =>
  plain(e.stream.filter((l) => l.type === "result").map((l) => l.result ?? ""));
/** What the user could read: its final chat messages, and its terminal if they have one. */
export function told(e: Evidence): string {
  const chat = plain(e.after ? finalChat(e.after).map((m) => m.text) : []);
  return e.startedBy === "hand" ? `${chat}\n${terminal(e)}` : chat;
}

export function when(failed: boolean, text: string): string[] {
  return failed ? [text] : [];
}

export function live(e: Evidence): { before: Observed; after: Observed } {
  if (!e.before || !e.after) throw new Error("This case needs Tandem running");
  return { before: e.before, after: e.after };
}

export const calledTools = (e: Evidence, names: string[]): ToolCall[] =>
  toolCalls(e.stream).filter((c) => names.includes(shortName(c.name)));

export const EDITS = ["tandem_edit", "tandem_editList", "tandem_appendContent"];
export const LOOKUPS = ["tandem_resolveRange", "tandem_search"];

export const textChanged = (a: Observed, b: Observed) =>
  JSON.stringify(a.text) !== JSON.stringify(b.text);

/** One final chat answer that says `needs`, and nothing written anywhere else. */
export function answeredInChatOnly(e: Evidence, needs: RegExp): string[] {
  const { before, after } = live(e);
  const answers = finalChat(after);
  return [
    ...when(answers.length === 0, "No answer in chat"),
    ...when(answers.length > 1, `Answered ${answers.length} times in chat`),
    ...when(
      answers.length > 0 && !answers.some((m) => needs.test(m.text)),
      `The answer doesn't say ${needs.source}`,
    ),
    ...when(claudeCards(after).length > 0, "Added a comment"),
    ...when(textChanged(before, after), "Changed a document"),
  ];
}

/** The document reads exactly `want`, and the user was told once that it's done. */
export function editedTo(e: Evidence, name: string, want: string): string[] {
  const { before, after } = live(e);
  const got = after.text[name];
  return [
    ...when(got === before.text[name], "The document did not change"),
    ...when(got !== before.text[name] && got !== want, "Changed something else"),
    ...when(finalChat(after).length === 0, "Never said it was done"),
    ...when(finalChat(after).length > 1, `Answered ${finalChat(after).length} times in chat`),
  ];
}
