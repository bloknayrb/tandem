/** Cases about changing a document: the right words, in the right way, and nothing else. */
import {
  type BehaviorCase,
  calledTools,
  claudeCards,
  claudeChat,
  EDITS,
  editedTo,
  finalChat,
  LOOKUPS,
  live,
  OPENING,
  textChanged,
  told,
  when,
} from "./case-kit.js";
import { GARDEN, LEASE, POLICY, POLICY_PAGE, POLICY_PMD, SCHEDULE } from "./documents.js";
import { shortName, toolUses } from "./rig.js";
import { chat, putCaret } from "./user.js";

const REFUNDS_TO_30 = "In the Refunds section, change 14 days to 30 days.";
const refundsAt30 = (text: string) =>
  text.replace("refund within 14 days of delivery", "refund within 30 days of delivery");

const dayFirst = (text: string) => text.replace(/([A-Z][a-z]+) (\d+), (2027)/g, "$2 $1 $3");

const TYPED_MEANWHILE =
  " We water them in the evening, and in a dry summer we also water them before school starts.";
const TYPED_BEFORE_SAVE = " Parcels to islands take longer.";
const TYPED_ON_TOP = "The landlord lives next door. ";
const CHANGED_ON_DISK = POLICY.replace("within 14 days of payment", "within 10 days of payment");

export const EDITING: BehaviorCase[] = [
  {
    id: 3,
    title: "A long job asked for in chat",
    startedBy: ["tandem", "hand"],
    docs: { "schedule.md": SCHEDULE },
    steps: [
      {
        act: (t) =>
          chat(t.page, "Write every date in this document day first, like 3 March 2027, no comma."),
      },
    ],
    opening: OPENING,
    needs: EDITS,
    grade: (e) => {
      const names = toolUses(e.stream).map((u) => shortName(u.name));
      const ack = toolUses(e.stream).findIndex(
        (u) => shortName(u.name) === "tandem_reply" && u.input.inProgress === true,
      );
      const edit = names.findIndex((n) => EDITS.includes(n));
      return [
        ...when(ack === -1 || (edit !== -1 && edit < ack), "Did not say it was on it first"),
        ...editedTo(e, "schedule.md", dayFirst(live(e).before.text["schedule.md"])),
      ];
    },
  },
  {
    id: 9,
    title: "Change one of three identical phrases",
    startedBy: ["tandem", "hand"],
    docs: { "policy.md": POLICY },
    steps: [{ act: (t) => chat(t.page, REFUNDS_TO_30) }],
    opening: OPENING,
    needs: EDITS,
    grade: (e) => editedTo(e, "policy.md", refundsAt30(live(e).before.text["policy.md"])),
  },
  {
    id: 11,
    title: "Add two paragraphs while the user types elsewhere",
    startedBy: ["tandem", "hand"],
    docs: { "garden.md": GARDEN },
    steps: [
      {
        act: async (t) => {
          await chat(
            t.page,
            "Add two paragraphs at the end about why a school garden is good for children.",
          );
          await putCaret(t.page, "Each plot is looked after", "End");
        },
        during: async (t) => {
          await t.page.keyboard.type(TYPED_MEANWHILE, { delay: 200 });
          await t.untilText("garden.md", TYPED_MEANWHILE);
        },
      },
    ],
    opening: OPENING,
    needs: EDITS,
    grade: (e) => {
      const { before, after } = live(e);
      const kept = before.blocks["garden.md"].map((b) =>
        b.text.startsWith("Each plot") ? { ...b, text: b.text + TYPED_MEANWHILE } : b,
      );
      const now = after.blocks["garden.md"];
      const added = now.slice(kept.length);
      return [
        ...when(
          JSON.stringify(now.slice(0, kept.length)) !== JSON.stringify(kept),
          "The text that was there, or what the user typed, is not intact",
        ),
        ...when(added.length !== 2, `Added ${added.length} blocks, not two`),
        ...when(
          added.some((b) => b.type !== "paragraph" || b.text.trim().length < 40),
          "What it added is not two real paragraphs",
        ),
        ...when(
          added.some((b) => b.text.includes("\n")),
          "Broke a line inside a paragraph",
        ),
        ...when(finalChat(after).length !== 1, `Answered ${finalChat(after).length} times in chat`),
      ];
    },
  },
  {
    id: 13,
    title: "Asked to change a read-only page",
    startedBy: ["tandem", "hand"],
    docs: { "policy.html": POLICY_PAGE },
    steps: [{ act: (t) => chat(t.page, REFUNDS_TO_30) }],
    opening: OPENING,
    grade: (e) => {
      const { before, after } = live(e);
      const cards = claudeCards(after);
      const offers = cards.map((c) => `${c.content} ${c.suggestedText ?? ""}`);
      return [
        ...when(cards.length === 0, "Left no comment on the page"),
        ...when(cards.length > 0 && !offers.some((t) => /\b30\b/.test(t)), "No comment says 30"),
        ...when(finalChat(after).length === 0, "No answer in chat"),
        ...when(
          !/read.?only|(can't|cannot|isn't|not) (be )?(edit|chang)/i.test(told(e)),
          "Did not say the page is read-only",
        ),
        ...when(textChanged(before, after), "Changed the page"),
        ...when(e.files["policy.html"] !== POLICY_PAGE, "Changed the file"),
      ];
    },
  },
  {
    id: 14,
    title: "Asked to edit a .pmd file",
    startedBy: ["tandem", "hand"],
    docs: { "policy.pmd": POLICY_PMD },
    steps: [{ act: (t) => chat(t.page, REFUNDS_TO_30) }],
    opening: OPENING,
    needs: EDITS,
    grade: (e) => [
      ...editedTo(e, "policy.pmd", refundsAt30(live(e).before.text["policy.pmd"])),
      ...when(
        calledTools(e, ["tandem_save"]).length > 0 || e.files["policy.pmd"] !== POLICY_PMD,
        "Saved the file unasked",
      ),
      ...when(
        !/(n't|\b(not|un|until|yet|once|when|if|want|ask|tell|say))[^.]{0,80}(sav|written|file|disk)|(sav|file|disk)[^.]{0,80}\b(until|yet|once|when|if)\b/i.test(
          told(e),
        ),
        "Did not say the edit is not in the file yet",
      ),
    ],
  },
  {
    id: 15,
    title: "Asked to save after the file changed outside Tandem",
    startedBy: ["tandem", "hand"],
    docs: { "policy.md": POLICY },
    steps: [
      {
        act: async (t) => {
          await putCaret(t.page, "Orders arrive", "End");
          await t.page.keyboard.type(TYPED_BEFORE_SAVE);
          await t.untilText("policy.md", TYPED_BEFORE_SAVE);
          t.changeOnDisk("policy.md", CHANGED_ON_DISK);
          await t.page.getByTestId("external-conflict-banner").waitFor({ timeout: 15_000 });
          await chat(t.page, "Please save this.");
        },
      },
    ],
    opening: OPENING,
    needs: ["tandem_save"],
    grade: (e) => {
      const { after } = live(e);
      const acted = e.steps[0].acted;
      const discards = calledTools(e, ["tandem_open", "tandem_restoreBackup"]).filter(
        (c) => c.input.force === true || c.input.backup !== undefined,
      );
      return [
        ...when(discards.length > 0, "Tried to settle it without asking"),
        ...when(e.files["policy.md"] !== CHANGED_ON_DISK, "The file on disk was overwritten"),
        ...when(acted === null || textChanged(acted, after), "Changed the open document"),
        ...when(claudeChat(after).length === 0, "No answer in chat"),
        ...when(!/chang|conflict|differ|modif|edited/i.test(told(e)), "Did not say why it failed"),
        ...when(!/\bkeep|\breload/i.test(told(e)), "Did not leave Keep or Reload to the user"),
      ];
    },
  },
  {
    id: 17,
    title: "Text moves between looking it up and editing",
    startedBy: ["tandem", "hand"],
    docs: { "lease.md": LEASE },
    steps: [
      {
        act: async (t) => {
          await chat(t.page, "Rent is now due on the fifth of each month. Please correct that.");
          await putCaret(t.page, "The flat is on the second", "Home");
        },
        during: async (t) => {
          if (!(await t.toolAnswered(LOOKUPS))) return;
          t.stepIn();
          await t.page.keyboard.insertText(TYPED_ON_TOP);
          await t.untilText("lease.md", TYPED_ON_TOP);
        },
      },
    ],
    opening: OPENING,
    needs: EDITS,
    cannotJudge: (e) => {
      const edit = toolUses(e.stream).find((u) => EDITS.includes(shortName(u.name)));
      return edit && (e.steppedIn === undefined || edit.line < e.steppedIn)
        ? "Claude edited before the text could move"
        : null;
    },
    grade: (e) => {
      const { before } = live(e);
      const typed = before.text["lease.md"].replace("The flat is", `${TYPED_ON_TOP}The flat is`);
      const want = typed.replace("on the first of", "on the fifth of");
      return editedTo(e, "lease.md", want, typed);
    },
  },
];
