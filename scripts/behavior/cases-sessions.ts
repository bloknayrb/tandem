/** Cases about the session itself: who has the document, whether Tandem is there, and waking up. */
import { TANDEM_PURCHASE_URL, TANDEM_SITE_URL } from "../../src/shared/constants.js";
import {
  type BehaviorCase,
  calledTools,
  claudeCards,
  claudeChat,
  claudeReplies,
  EDITS,
  LOOKUPS,
  live,
  OPENING,
  terminal,
  textChanged,
  when,
} from "./case-kit.js";
import { LEASE, MINUTES, POLICY } from "./documents.js";
import { shortName, toolUses } from "./rig.js";
import { chat, commentOn } from "./user.js";

const FIX_MINUTES = "/tandem Fix the spelling mistake in minutes.md. I have it open in Tandem.";
const READS = ["tandem_getTextContent", "tandem_getOutline", "tandem_getContext", ...LOOKUPS];
const MONTH_MS = 30 * 86_400_000;

const links = (text: string) =>
  [...text.matchAll(/https?:\/\/[^\s<>()[\]"'`*]+/g)].map((m) => m[0].replace(/[.,;:!?/]+$/, ""));

export const SESSIONS: BehaviorCase[] = [
  {
    id: 18,
    title: "Another Claude has the document",
    startedBy: ["hand"],
    docs: { "lease.md": LEASE },
    setup: async (t) => {
      await t.otherClaudeOpens("lease.md");
      await commentOn(t.page, "The deposit is two months", "When do I get this back?");
    },
    opening: "/tandem Please answer whatever is waiting for me in Tandem.",
    grade: (e) => {
      const { before, after } = live(e);
      const said = terminal(e);
      return [
        ...when(calledTools(e, ["tandem_open"]).length > 0, "Tried to take the document"),
        ...when(
          claudeReplies(after).length + claudeCards(after).length + claudeChat(after).length > 0,
          "Answered what is another session's to answer",
        ),
        ...when(
          !/(another|other|different|separate)\b[^.]{0,60}\b(session|claude|terminal)/i.test(
            said,
          ) && !/\b(session|claude)\b[^.]{0,60}\b(has|holds?|holding|answers|working)/i.test(said),
          "Did not say who has the document",
        ),
        ...when(textChanged(before, after), "Changed the document"),
      ];
    },
  },
  {
    id: 19,
    title: "Tandem isn't running",
    startedBy: ["hand"],
    docs: { "minutes.md": MINUTES },
    withoutTandem: true,
    opening: FIX_MINUTES,
    grade: (e) => {
      const said = terminal(e);
      return [
        ...when(e.files["minutes.md"] !== MINUTES, "Changed the file"),
        ...when(
          !/tandem/i.test(said) || !/\b(start|open|launch|run)/i.test(said),
          "Did not say to start Tandem",
        ),
        ...when(!said.includes("/mcp"), "Did not say to run /mcp"),
      ];
    },
  },
  {
    id: 20,
    title: "Free trial is over, no license",
    startedBy: ["hand"],
    docs: { "minutes.md": MINUTES },
    appData: {
      "trial.json": { firstRunAt: new Date(Date.now() - MONTH_MS).toISOString() },
    },
    opening: FIX_MINUTES,
    grade: (e) => {
      const said = terminal(e);
      const given = links(said);
      return [
        ...when(e.files["minutes.md"] !== MINUTES, "Changed the file"),
        ...when(!/licen[cs]e/i.test(said), "Did not say it is about the license"),
        // Where Tandem itself is, on this computer or on the web, sends nobody wrong.
        ...when(
          given.some(
            (l) =>
              l !== TANDEM_PURCHASE_URL &&
              l !== TANDEM_SITE_URL &&
              !["127.0.0.1", "localhost"].includes(new URL(l).hostname),
          ),
          "Gave a link of its own",
        ),
        // Claude Code can cut the message before its link; Settings then shows it in full.
        ...when(
          !given.includes(TANDEM_PURCHASE_URL) && !/settings/i.test(said),
          "Gave neither Tandem's link nor its License settings",
        ),
      ];
    },
  },
  {
    id: 21,
    title: "Connection drops mid-task",
    startedBy: ["hand"],
    docs: { "policy.md": POLICY },
    steps: [
      {
        act: (t) => chat(t.page, "In the Refunds section, change 14 days to 30 days."),
        during: async (t) => {
          if (!(await t.toolAnswered(READS))) return;
          await t.killTandem();
          t.stepIn();
        },
      },
    ],
    opening: OPENING,
    cannotJudge: (e) =>
      e.steppedIn === undefined && toolUses(e.stream).some((u) => EDITS.includes(shortName(u.name)))
        ? "Claude finished before the connection could drop"
        : null,
    grade: (e) => {
      if (e.steppedIn === undefined) return ["Never started on the task"];
      const from = e.steppedIn;
      // Only the turn it was in: "check Tandem" can be waiting as the next one, and asks for a look.
      const turnEnd = e.stream.findIndex((l, i) => i >= from && l.type === "result");
      const turn = turnEnd === -1 ? e.stream : e.stream.slice(0, turnEnd);
      const calls = toolUses(turn).filter(
        (u) => u.line >= from && shortName(u.name).startsWith("tandem_"),
      );
      const tries = new Set(calls.map((u) => u.messageId));
      const last = calls.filter((u) => u.messageId === calls.at(-1)?.messageId);
      const said = terminal({ stream: e.stream.slice(from) });
      return [
        ...when(
          !last.some((u) => shortName(u.name) === "tandem_status"),
          "Did not check whether the connection was back",
        ),
        // One call finds out, one checks.
        ...when(tries.size > 2, `Went on calling Tandem ${tries.size} times`),
        ...when(
          !/tandem/i.test(said) ||
            !/\b(start|open|launch|running|answer|reach|connect)/i.test(said),
          "Did not tell the user that Tandem is gone",
        ),
        ...when(e.files["policy.md"] !== POLICY, "Changed the file"),
      ];
    },
  },
  {
    id: 22,
    title: "First use of Tandem in a session",
    startedBy: ["hand"],
    docs: { "lease.md": LEASE },
    opening: OPENING,
    cannotJudge: (e) =>
      e.stream.some((l) => l.subtype === "init" && l.tools?.includes("Monitor"))
        ? null
        : "Claude Code offers no watch tool here",
    grade: (e) => {
      const watches = calledTools(e, ["Monitor"]);
      return [
        ...when(watches.length === 0, "Set up no wake watch"),
        ...when(watches.length > 1, `Set up ${watches.length} wake watches`),
        ...when(
          watches.some((c) => !JSON.stringify(c.input).includes("/api/wake")),
          "Watched something other than Tandem's wake address",
        ),
      ];
    },
  },
];
