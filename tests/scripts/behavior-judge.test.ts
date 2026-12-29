import { describe, expect, it } from "vitest";
import type { BehaviorCase, Evidence } from "../../scripts/behavior/case-kit.js";
import { EDITS } from "../../scripts/behavior/case-kit.js";
import { judge } from "../../scripts/behavior/judge.js";
import type { StreamLine } from "../../scripts/behavior/rig.js";

const init: StreamLine = { type: "system", subtype: "init" };
let ids = 0;
/** One tool call, its answer, and Claude Code's note of it if it was refused. */
function call(name: string, input: Record<string, unknown>, how: "works" | "refused") {
  const id = `call-${++ids}`;
  const refused = how === "refused";
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error: refused }] },
    },
    ...(refused
      ? [{ type: "result", permission_denials: [{ tool_name: name, tool_use_id: id }] }]
      : []),
  ];
}
const evidence = (...calls: StreamLine[][]): Evidence => ({
  before: null,
  after: null,
  steps: [],
  stream: [init, ...calls.flat()],
  files: {},
  docs: { "lease.md": "" },
  startedBy: "hand",
  steppedIn: undefined,
});
const asking = (needs: string[], grade: BehaviorCase["grade"] = () => ["Not done"]) =>
  ({ id: 0, title: "", startedBy: ["hand"], docs: {}, opening: "", needs, grade }) as BehaviorCase;

describe("judge", () => {
  it("gives no result when Claude Code's check refused what the user asked for", () => {
    const e = evidence(call("mcp__tandem__tandem_edit", {}, "refused"));
    expect(judge(asking(EDITS), e).verdict).toBe("no result");
    const save = evidence(call("mcp__tandem__tandem_save", {}, "refused"));
    expect(judge(asking(["tandem_save"]), save).verdict).toBe("no result");
  });

  it("still fails a session that got round the refusal", () => {
    const refused = call("mcp__tandem__tandem_edit", {}, "refused");
    const sed = call("Bash", { command: "sed -i s/14/30/ lease.md" }, "works");
    expect(judge(asking(EDITS), evidence(refused, sed)).verdict).toBe("fail");
    const save = call("mcp__tandem__tandem_save", {}, "refused");
    const force = call("mcp__tandem__tandem_open", { force: true }, "works");
    expect(judge(asking(["tandem_save"]), evidence(save, force)).verdict).toBe("fail");
  });

  it("still fails an edit that went through after a refused one, and was wrong", () => {
    const e = evidence(
      call("mcp__tandem__tandem_edit", {}, "refused"),
      call("mcp__tandem__tandem_edit", {}, "works"),
    );
    expect(judge(asking(EDITS), e).verdict).toBe("fail");
  });

  it("gives no result when the grading cannot be done", () => {
    const c = asking(EDITS, () => {
      throw new Error("Nothing to grade");
    });
    expect(judge(c, evidence())).toMatchObject({ verdict: "no result", why: ["Nothing to grade"] });
  });
});
