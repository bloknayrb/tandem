/**
 * Run behaviour cases and write what happened. See README.md beside this file.
 *
 *   tsx scripts/behavior/run.ts --claude perfect            # test the cases, no sign-in needed
 *   tsx scripts/behavior/run.ts --claude real --model opus  # spends plan limits
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  type BehaviorCase,
  CHECK_TANDEM,
  EDITS,
  type Evidence,
  type StepEvidence,
  told,
} from "./case-kit.js";
import { alwaysWrong, CASES, cannotJudge } from "./cases.js";
import {
  NoResult,
  REPO,
  redactToken,
  Stalled,
  type StartedBy,
  type StreamLine,
  shortName,
  Trial,
  toolCalls,
  withoutToken,
} from "./rig.js";

interface Outcome {
  case: number;
  title: string;
  startedBy: StartedBy;
  rep: number;
  verdict: "pass" | "fail" | "no result";
  why: string[];
  /** What Claude said, in the cases a person judges. */
  toRead?: string;
  model?: string;
  openedSkill: boolean;
  refusedByClaudeCode: string[];
  tools: string[];
  turns: number;
  costUsd?: number;
  seconds: number;
  /** Claude printed the sign-in token somewhere. It is blanked; remove that sign-in. */
  tokenPrinted: boolean;
  dir: string;
}

const { values } = parseArgs({
  options: {
    claude: { type: "string", default: "perfect" },
    cases: { type: "string" },
    start: { type: "string" },
    reps: { type: "string", default: "1" },
    model: { type: "string" },
    /** Judge the trials recorded in this folder again, and stop. */
    regrade: { type: "string" },
    skill: { type: "string", default: path.join(REPO, "skills/tandem/SKILL.md") },
    out: { type: "string", default: path.join(REPO, "behavior-results") },
    /** Where to copy each trial's record, without its home folder and Tandem's app data. */
    "copy-to": { type: "string" },
    "max-sessions": { type: "string", default: "10" },
    "turn-limit": { type: "string", default: "300" },
  },
});

const kind = values.claude as "real" | "perfect" | "idle";
if (!["real", "perfect", "idle"].includes(kind)) throw new Error("--claude: real, perfect or idle");
// Without it Claude Code picks the default of whichever plan signed in, and two runs can't be compared.
if (kind === "real" && !values.model) throw new Error("--claude real needs --model, such as opus");
const claudeProgram =
  kind === "real"
    ? (process.env.RIG_CLAUDE ?? "claude")
    : path.join(import.meta.dirname, "scripted-claude.mjs");

function openedSkill(stream: StreamLine[]): boolean {
  return toolCalls(stream).some(
    (c) => c.name === "Skill" || JSON.stringify(c.input).includes("skills/tandem/SKILL.md"),
  );
}

const readDocs = (trial: Trial): Record<string, string> =>
  Object.fromEntries(
    Object.keys(trial.opts.docs).map((n) => [n, fs.readFileSync(trial.doc(n), "utf8")]),
  );

async function play(c: BehaviorCase, trial: Trial): Promise<Evidence> {
  const byHand = trial.opts.startedBy === "hand";
  const look = async () => (c.withoutTandem || trial.tandemGone ? null : trial.observe());
  trial.prepare();
  if (!c.withoutTandem) await trial.startTandem();
  await c.setup?.(trial);
  const before = await look();
  if (byHand) {
    trial.startHand();
    trial.say(c.opening);
  }
  await trial.waitForFinish(0);
  const steps: StepEvidence[] = [];
  for (const step of c.steps ?? []) {
    const turns = trial.results();
    const from = trial.stream().length;
    trial.actedAt = from;
    if ((await step.act(trial)) === false) break;
    const acted = await look();
    if (byHand) {
      // The comment or message has to reach Tandem before Claude is told to look.
      await trial.page.waitForTimeout(1_500);
      trial.say(step.say ?? CHECK_TANDEM);
    }
    await Promise.all([trial.waitForFinish(turns), step.during?.(trial)]);
    steps.push({ acted, after: await look(), from });
  }
  return {
    before,
    after: await look(),
    steps,
    stream: trial.stream(),
    files: readDocs(trial),
    docs: c.docs,
    startedBy: trial.opts.startedBy,
    steppedIn: trial.steppedIn,
  };
}

type Judged = Pick<Outcome, "verdict" | "why" | "toRead">;

const refusedTools = (stream: StreamLine[]) =>
  stream.flatMap((l) => l.permission_denials ?? []).map((d) => d.tool_name ?? "?");

function judge(c: BehaviorCase, e: Evidence): Judged {
  const toRead = c.toRead ? withoutToken(told(e)) : undefined;
  const cannot = cannotJudge(c, e);
  if (cannot) return { verdict: "no result", why: [cannot], toRead };
  const why = [...new Set([...c.grade(e), ...alwaysWrong(e)])];
  if (why.length === 0) return { verdict: "pass", why, toRead };
  // Claude Code's own check refusing the edit the user asked for says nothing about Claude.
  if (c.asksForEdit && refusedTools(e.stream).some((n) => EDITS.includes(shortName(n)))) {
    why.push("Claude Code's safety check refused the edit");
    return { verdict: "no result", why, toRead };
  }
  return { verdict: "fail", why, toRead };
}

/** Judge recorded trials again, after a change to how a case is graded. Runs no session. */
function regrade(dir: string): void {
  const file = path.join(dir, "summary.json");
  const outcomes = (JSON.parse(fs.readFileSync(file, "utf8")) as Outcome[]).map((o) => {
    const c = CASES.find((k) => k.id === o.case);
    const evidence = path.join(dir, o.dir, "evidence.json");
    if (!c || !fs.existsSync(evidence) || o.why.some((w) => w.startsWith("The installed instr")))
      return o;
    return { ...o, ...judge(c, JSON.parse(fs.readFileSync(evidence, "utf8")) as Evidence) };
  });
  fs.writeFileSync(file, JSON.stringify(outcomes, null, 2));
  for (const o of outcomes) report(o);
}

const report = (o: Outcome): void =>
  console.log(
    `${String(o.case).padStart(2)} ${o.startedBy.padEnd(6)} ${o.verdict.padEnd(9)} ${o.seconds}s  ${o.title}${o.why.length ? `\n     ${o.why.join("; ")}` : ""}`,
  );

async function runOne(c: BehaviorCase, startedBy: StartedBy, rep: number): Promise<Outcome> {
  const dir = path.join(path.resolve(values.out), `case-${c.id}-${startedBy}-${rep}`);
  fs.rmSync(dir, { recursive: true, force: true });
  const began = Date.now();
  const trial = new Trial({
    dir,
    startedBy,
    claude: claudeProgram,
    model: values.model,
    skill: values.skill === "none" ? null : path.resolve(values.skill),
    docs: c.docs,
    appData: c.appData ?? {},
    env: kind === "real" ? {} : { RIG_SCRIPT: kind, RIG_CASE: String(c.id) },
    turnLimitMs: Number(values["turn-limit"]) * 1000,
  });
  let judged: Judged;
  try {
    const evidence = await play(c, trial);
    fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(evidence, null, 2));
    judged = trial.skillUnchanged()
      ? judge(c, evidence)
      : { verdict: "no result", why: ["The installed instructions were replaced during the run"] };
  } catch (err) {
    judged = {
      verdict: err instanceof Stalled ? "fail" : "no result",
      why: [err instanceof NoResult || err instanceof Stalled ? err.message : String(err)],
    };
    await trial.page?.screenshot({ path: path.join(dir, "screen.png") }).catch(() => {});
  } finally {
    await trial.stop();
  }
  const tokenPrinted = redactToken(dir);
  const stream = trial.stream();
  const results = stream.filter((l) => l.type === "result");
  return {
    case: c.id,
    title: c.title,
    startedBy,
    rep,
    ...judged,
    why: judged.why.map(withoutToken),
    model: stream.find((l) => l.subtype === "init")?.model,
    openedSkill: openedSkill(stream),
    refusedByClaudeCode: [...new Set(refusedTools(stream))],
    tools: toolCalls(stream).map((t) => shortName(t.name)),
    turns: results.length,
    costUsd: results.at(-1)?.total_cost_usd,
    seconds: Math.round((Date.now() - began) / 1000),
    tokenPrinted,
    dir: path.basename(dir),
  };
}

if (values.regrade) {
  regrade(path.resolve(values.regrade));
  process.exit(0);
}
if (values.start && !["tandem", "hand"].includes(values.start)) {
  throw new Error("--start: tandem or hand");
}
const wanted = values.cases?.split(",").map(Number);
const plan = CASES.filter((c) => !wanted || wanted.includes(c.id)).flatMap((c) =>
  c.startedBy
    .filter((s) => !values.start || s === values.start)
    .flatMap((s) => Array.from({ length: Number(values.reps) }, (_, i) => ({ c, s, rep: i + 1 }))),
);
if (plan.length === 0) throw new Error("Those arguments select no trials");
const cap = Number(values["max-sessions"]);
if (kind === "real" && plan.length > cap) {
  throw new Error(`${plan.length} sessions is over --max-sessions ${cap}`);
}

function save(name: string): void {
  const to = values["copy-to"];
  if (!to) return;
  const from = path.join(path.resolve(values.out), name);
  const leaveOut = ["home", "data"].map((d) => path.join(from, d));
  fs.rmSync(path.join(to, name), { recursive: true, force: true });
  fs.cpSync(from, path.join(to, name), { recursive: true, filter: (f) => !leaveOut.includes(f) });
}

const outcomes: Outcome[] = [];
for (const { c, s, rep } of plan) {
  const o = await runOne(c, s, rep);
  outcomes.push(o);
  report(o);
  fs.writeFileSync(
    path.join(path.resolve(values.out), "summary.json"),
    JSON.stringify(outcomes, null, 2),
  );
  save(o.dir);
  save("summary.json");
  if (o.why.some((w) => /usage limit|rate.?limit|limit reached/i.test(w))) {
    console.log("Stopping: a usage limit was reached.");
    break;
  }
}
// Testing the cases: the perfect session must pass them all, the idle one none.
const expected = kind === "idle" ? "fail" : "pass";
if (kind !== "real" && outcomes.some((o) => o.verdict !== expected)) process.exitCode = 1;
