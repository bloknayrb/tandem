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
  alwaysWrong,
  type BehaviorCase,
  CASES,
  cannotJudge,
  checkTandem,
  type Evidence,
  readDocs,
} from "./cases.js";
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

async function play(c: BehaviorCase, trial: Trial): Promise<Evidence> {
  const byHand = trial.opts.startedBy === "hand";
  trial.prepare();
  if (!c.withoutTandem) await trial.startTandem();
  const before = c.withoutTandem ? null : await trial.observe();
  if (byHand) {
    trial.startHand();
    trial.say(c.opening);
  }
  await trial.waitForFinish(0);
  if (c.act) {
    const turns = trial.results();
    await c.act(trial);
    if (byHand) {
      // The comment or message has to reach Tandem before Claude is told to look.
      await trial.page.waitForTimeout(1_500);
      trial.say(checkTandem);
    }
    await trial.waitForFinish(turns);
  }
  return {
    before,
    after: c.withoutTandem ? null : await trial.observe(),
    stream: trial.stream(),
    files: readDocs(trial),
    docs: c.docs,
    startedBy: trial.opts.startedBy,
  };
}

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
    env: kind === "real" ? {} : { RIG_SCRIPT: kind, RIG_CASE: String(c.id) },
    turnLimitMs: Number(values["turn-limit"]) * 1000,
  });
  let verdict: Outcome["verdict"];
  let why: string[];
  try {
    const evidence = await play(c, trial);
    fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(evidence, null, 2));
    const cannot = cannotJudge(c, evidence.stream);
    why = cannot ? [cannot] : [...c.grade(evidence), ...alwaysWrong(evidence)];
    verdict = cannot ? "no result" : why.length === 0 ? "pass" : "fail";
    if (!cannot && !trial.skillUnchanged()) {
      verdict = "no result";
      why = ["The installed instructions were replaced during the run"];
    }
  } catch (err) {
    verdict = err instanceof Stalled ? "fail" : "no result";
    why = [err instanceof NoResult || err instanceof Stalled ? err.message : String(err)];
    await trial.page?.screenshot({ path: path.join(dir, "screen.png") }).catch(() => {});
  } finally {
    await trial.stop();
  }
  const tokenPrinted = redactToken(dir);
  const stream = trial.stream();
  const results = stream.filter((l) => l.type === "result");
  const refused = results.flatMap((r) => r.permission_denials ?? []).map((d) => d.tool_name ?? "?");
  // Claude Code's own check refusing the edit the user asked for says nothing about Claude.
  if (verdict === "fail" && c.id === 9 && refused.some((n) => shortName(n) === "tandem_edit")) {
    verdict = "no result";
    why.push("Claude Code's safety check refused the edit");
  }
  return {
    case: c.id,
    title: c.title,
    startedBy,
    rep,
    verdict,
    why: why.map(withoutToken),
    model: stream.find((l) => l.subtype === "init")?.model,
    openedSkill: openedSkill(stream),
    refusedByClaudeCode: [...new Set(refused)],
    tools: toolCalls(stream).map((t) => shortName(t.name)),
    turns: results.length,
    costUsd: results.at(-1)?.total_cost_usd,
    seconds: Math.round((Date.now() - began) / 1000),
    tokenPrinted,
    dir: path.basename(dir),
  };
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
  console.log(
    `${String(c.id).padStart(2)} ${s.padEnd(6)} ${o.verdict.padEnd(9)} ${o.seconds}s  ${c.title}${o.why.length ? `\n     ${o.why.join("; ")}` : ""}`,
  );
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
